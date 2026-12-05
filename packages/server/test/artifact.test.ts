import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { OpenCode } from "@opencode/client"
import { Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"
import { startServer } from "./fixture/server"

const client = (handler: (request: Request) => Promise<Response>) =>
  OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: Object.assign((input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init)), {
      preconnect: fetch.preconnect,
    }),
  })

it.live("manages local and plugin-backed artifacts through /api/experimental/artifacts when enabled", () =>
  Effect.gen(function* () {
    const dir = (yield* tmpdirScoped("opencode-artifact-api-")).path
    const global = path.join(dir, "global")
    const enabled = path.join(dir, "enabled")
    const enabledOther = path.join(dir, "enabled-other")
    const disabled = path.join(dir, "disabled")
    const pluginDir = path.join(dir, "custom-artifact-plugin")

    yield* Effect.promise(async () => {
      await Promise.all([global, enabled, enabledOther, disabled, pluginDir].map((item) => fs.mkdir(item, { recursive: true })))
      await fs.writeFile(
        path.join(pluginDir, "package.json"),
        JSON.stringify({ name: "custom-artifact-plugin", type: "module", exports: "./index.js" }),
      )
      await fs.writeFile(
        path.join(pluginDir, "index.js"),
        `
const store = new Map()
const decoder = new TextDecoder()
const encoder = new TextEncoder()
export default {
  id: "test-s3-artifacts",
  async setup(ctx) {
    await ctx.experimental.artifact.transform((editor) => {
      editor.add({
        id: "s3",
        name: "S3 Static",
        capabilities: ["static"],
        prompt: "Artifacts go to a static S3 bucket.",
        async create(input) {
          store.set(input.id, Object.fromEntries(Object.entries(input.files).map(([k, v]) => [k, decoder.decode(v)])))
          return { url: "https://artifacts.example.test/" + input.id + "/" }
        },
        async read(id) {
          const item = store.get(id) ?? {}
          return Object.fromEntries(Object.entries(item).map(([k, v]) => [k, encoder.encode(v)]))
        },
        async update(id, input) {
          store.set(id, Object.fromEntries(Object.entries(input.files).map(([k, v]) => [k, decoder.decode(v)])))
          return { url: "https://artifacts.example.test/" + id + "/" }
        },
        async delete(id) {
          store.delete(id)
        },
      })
    })
  },
}
`,
      )
      await fs.writeFile(
        path.join(enabled, "opencode.json"),
        JSON.stringify({
          plugins: [{ package: pluginDir }],
          experimental: { artifacts: true },
        }),
      )
      await fs.writeFile(
        path.join(enabledOther, "opencode.json"),
        JSON.stringify({
          experimental: { artifacts: true },
        }),
      )
    })

    const server = yield* serveRoutes({
      app: { version: "test" },
      database: { path: path.join(dir, "opencode.db") },
      config: { directory: global, project: true, claude: false },
      models: { fetch: false },
      fs: { filewatcher: false },
    })
    const handler = server.handler
    const api = client(handler)
    yield* server.pluginsLoaded(enabled)

    yield* Effect.promise(async () => {
      // Disabled location returns ForbiddenError
      await expect(
        api.experimental.artifacts.list({ location: { directory: disabled } }),
      ).rejects.toMatchObject({ _tag: "ForbiddenError" })

      // Providers list includes built-in local (default) and plugin-registered s3
      const providers = await api.experimental.artifacts.providers({ location: { directory: enabled } })
      expect(providers.data).toEqual([
        { id: "local", name: "Local", capabilities: ["static"], default: true },
        { id: "s3", name: "S3 Static", capabilities: ["static"], default: false },
      ])

      const session = await api.session.create({ location: { directory: enabled } })

      // Create local multi-file artifact linked to session
      const created = await api.experimental.artifacts.create({
        location: { directory: enabled },
        sessionID: session.id,
        title: "Wait stats",
        files: {
          "index.html": "<!doctype html><h1>v1</h1><script src='./assets/app.js'></script>",
          "assets/app.js": "window.VERSION = 1",
        },
      })
      expect(created.data).toMatchObject({
        provider: "local",
        sessionID: session.id,
        title: "Wait stats",
        entry: "index.html",
        url: `/api/experimental/artifacts/${encodeURIComponent(created.data.id)}/view/`,
      })

      // Redirects /view -> /view/ with 308 so relative "./assets/*" resolves
      const redirect = await handler(
        new Request(`http://opencode.local/api/experimental/artifacts/${created.data.id}/view`),
      )
      expect(redirect.status).toBe(308)
      expect(redirect.headers.get("location")).toBe(`/api/experimental/artifacts/${created.data.id}/view/`)

      // Serves entry HTML and relative JS in a sandboxed opaque origin without requiring location query
      const v1Html = await handler(
        new Request(`http://opencode.local/api/experimental/artifacts/${created.data.id}/view/`),
      )
      expect(v1Html.status).toBe(200)
      expect(v1Html.headers.get("content-type")).toContain("text/html")
      expect(v1Html.headers.get("content-security-policy")).toBe("sandbox allow-scripts")
      expect(await v1Html.text()).toContain("<h1>v1</h1>")

      // Sessionless SDK artifact also resolves its stored directory at /view/
      const sessionless = await api.experimental.artifacts.create({
        location: { directory: enabled },
        title: "Standalone report",
        files: { "index.html": "<h1>no-session</h1>" },
      })
      const sessionlessHtml = await handler(
        new Request(`http://opencode.local${sessionless.data.url}`),
      )
      expect(sessionlessHtml.status).toBe(200)
      expect(await sessionlessHtml.text()).toContain("<h1>no-session</h1>")

      // Another enabled project cannot list, read, update, or delete this project's artifacts
      const otherList = await api.experimental.artifacts.list({ location: { directory: enabledOther } })
      expect(otherList.data).toEqual([])
      await expect(
        api.experimental.artifacts.get({ artifactID: created.data.id, location: { directory: enabledOther } }),
      ).rejects.toMatchObject({ _tag: "ArtifactNotFoundError" })
      await expect(
        api.experimental.artifacts.delete({ artifactID: created.data.id, location: { directory: enabledOther } }),
      ).rejects.toMatchObject({ _tag: "ArtifactNotFoundError" })

      const v1Js = await handler(
        new Request(`http://opencode.local/api/experimental/artifacts/${created.data.id}/view/assets/app.js`),
      )
      expect(v1Js.status).toBe(200)
      expect(await v1Js.text()).toBe("window.VERSION = 1")

      // Update replaces files at the same ID and URL
      const updated = await api.experimental.artifacts.update({
        artifactID: created.data.id,
        files: {
          "index.html": "<!doctype html><h1>v2</h1>",
        },
      })
      expect(updated.data.url).toBe(created.data.url)

      const latestHtml = await handler(
        new Request(`http://opencode.local/api/experimental/artifacts/${created.data.id}/view/`),
      )
      expect(await latestHtml.text()).toContain("<h1>v2</h1>")

      // Per-request override to plugin-registered "s3" provider
      const remote = await api.experimental.artifacts.create({
        location: { directory: enabled },
        sessionID: session.id,
        provider: "s3",
        title: "Shared bundle",
        files: { "index.html": "<p>remote</p>" },
      })
      expect(remote.data).toMatchObject({
        provider: "s3",
        url: `https://artifacts.example.test/${remote.data.id}/`,
      })

      const fetchedRemote = await api.experimental.artifacts.get({
        artifactID: remote.data.id,
        location: { directory: enabled },
      })
      expect(fetchedRemote.data.files).toEqual({ "index.html": "<p>remote</p>" })

      const listedS3 = await api.experimental.artifacts.list({
        sessionID: session.id,
        provider: "s3",
      })
      expect(listedS3.data.map((item) => item.id)).toEqual([remote.data.id])

      // Delete removes record and returns 404 thereafter
      await api.experimental.artifacts.delete({ artifactID: created.data.id, location: { directory: enabled } })
      await expect(
        api.experimental.artifacts.get({ artifactID: created.data.id, location: { directory: enabled } }),
      ).rejects.toMatchObject({
        _tag: "ArtifactNotFoundError",
      })
    })
  }),
  // As the suite's first server boot, this test pays the process's cold load of the Location graph (built-in plugins,
  // the models catalog, lazily imported modules). sdk's first host boot shows that cost: 0.7-4s on Windows CI against
  // 0.25s on Linux. This test then boots three Locations and a local plugin.
  30_000,
)

it.live(
  "lets an artifact page save and read its own data with the token its view hands it, and nothing else",
  () =>
    Effect.gen(function* () {
      const tmp = (yield* tmpdirScoped("opencode-artifact-data-api-")).path
      const project = path.join(tmp, "project")
      yield* Effect.promise(async () => {
        await fs.mkdir(project, { recursive: true })
        await fs.writeFile(path.join(project, "opencode.json"), JSON.stringify({ experimental: { artifacts: true } }))
      })
      const server = yield* startServer(path.join(tmp, "config"))
      const at = (route: string) => {
        const url = new URL(route, server.base)
        url.searchParams.set("location[directory]", project)
        return url
      }
      const call = (route: string | URL, init: RequestInit = {}) =>
        fetch(typeof route === "string" ? new URL(route, server.base) : route, init)
      // What a sandboxed page's fetch sends: an opaque origin, cross-site, no credentials.
      const page = { origin: "null", "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" }

      yield* Effect.promise(async () => {
        const create = async (title: string) => {
          const response = await call(at("/api/experimental/artifacts"), {
            method: "POST",
            headers: { ...server.headers, "content-type": "application/json" },
            body: JSON.stringify({
              title,
              files: { "index.html": "<!DOCTYPE html><html><head><title>t</title></head><body>hi</body></html>" },
            }),
          })
          expect(response.status).toBe(200)
          return ((await response.json()) as { data: { id: string } }).data.id
        }
        const id = await create("Rulings")
        const other = await create("Other")

        // The view (opened with the server's credential, as the app's new tab does) carries the shim after the doctype.
        const view = await call(`/api/experimental/artifacts/${id}/view/`, { headers: server.headers })
        expect(view.status).toBe(200)
        const html = await view.text()
        expect(html.startsWith("<!DOCTYPE html><script>")).toBe(true)
        expect(html).toContain("window,\"opencodeArtifact\"")
        expect(html).not.toContain("secret")
        expect(html).not.toContain(btoa("opencode:secret"))
        const token = /"token":"([^"]+)"/.exec(html)?.[1]
        expect(token).toBeDefined()

        const data = (artifact: string, rest: string, key = token) => {
          const url = new URL(`/api/experimental/artifacts/${artifact}/data/${rest}`, server.base)
          if (key) url.searchParams.set("token", key)
          return url
        }

        // Write and read back from the page's opaque origin with the token alone.
        const put = await call(data(id, "rulings/q1"), {
          method: "POST",
          headers: { ...page, "content-type": "text/plain" },
          body: JSON.stringify({ verdict: "accept" }),
        })
        expect(put.status).toBe(200)
        expect(put.headers.get("access-control-allow-origin")).toBe("*")
        expect(await put.json()).toMatchObject({ doc: "q1", value: { verdict: "accept" } })
        const got = await call(data(id, "rulings/q1"), { headers: page })
        expect(got.status).toBe(200)
        expect(((await got.json()) as { value: unknown }).value).toEqual({ verdict: "accept" })
        const listed = await call(data(id, "rulings"), { headers: page })
        expect(((await listed.json()) as { doc: string }[]).map((doc) => doc.doc)).toEqual(["q1"])

        // Missing docs and bad input answer readably from the page.
        const missing = await call(data(id, "rulings/q9"), { headers: page })
        expect(missing.status).toBe(404)
        expect(missing.headers.get("access-control-allow-origin")).toBe("*")
        const bad = await call(data(id, "rulings/q2"), { method: "POST", headers: page, body: "{not json" })
        expect(bad.status).toBe(400)
        const big = await call(data(id, "rulings/q3"), {
          method: "POST",
          headers: page,
          body: JSON.stringify("x".repeat(70 * 1024)),
        })
        expect(big.status).toBe(400)
        // The pre-router refuses dot segments outright; the service refuses any other bad name.
        const dots = await call(data(id, "rulings/%2E%2E"), { method: "POST", headers: page, body: "1" })
        expect(dots.status).toBe(401)
        const hidden = await call(data(id, "rulings/.hidden"), { method: "POST", headers: page, body: "1" })
        expect(hidden.status).toBe(400)

        // The token opens only its own artifact's data, and never the rest of the API.
        expect((await call(data(other, "rulings/q1"), { headers: page })).status).toBe(401)
        expect((await call(data(id, "rulings/q1", ""), { headers: page })).status).toBe(401)
        expect((await call(data(id, "rulings/q1", "1.forged"), { headers: page })).status).toBe(401)
        const api = new URL(`/api/experimental/artifacts/${id}`, server.base)
        api.searchParams.set("token", token!)
        // Refused by the cross-site guard (403) before authorization would refuse it (401).
        expect([401, 403]).toContain((await call(api, { headers: page })).status)
        expect((await call(api)).status).toBe(401)
        const view2 = new URL(`/api/experimental/artifacts/${id}/view/`, server.base)
        view2.searchParams.set("token", token!)
        expect((await call(view2)).status).toBe(401)

        // Agents read the same documents with the server's credential.
        const agent = await call(data(id, "rulings", ""), { headers: server.headers })
        expect(agent.status).toBe(200)
        expect(((await agent.json()) as { value: unknown }[])[0]?.value).toEqual({ verdict: "accept" })
      })
    }),
  30_000,
)
