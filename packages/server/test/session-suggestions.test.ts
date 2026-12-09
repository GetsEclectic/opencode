import { expect, setDefaultTimeout } from "bun:test"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionSuggest } from "@opencode/core/session/suggest"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Effect, Layer } from "effect"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

setDefaultTimeout(30_000)

it.live("serves a session's latest suggested replies", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-session-suggestions-")))
    const messageID = SessionMessage.ID.create()
    const cached = new Map<string, SessionSuggest.Suggestions>()
    const cache = Layer.succeed(
      SessionSuggest.Cache,
      SessionSuggest.Cache.of({
        get: (sessionID) => Effect.sync(() => cached.get(sessionID) ?? SessionSuggest.empty),
        set: (sessionID, value) => Effect.sync(() => void cached.set(sessionID, value)),
        clear: (sessionID) => Effect.sync(() => void cached.delete(sessionID)),
      }),
    )
    const handler = yield* ServerFetch.make(
      {
        app: { version: "test-version" },
        config: { directory: tmp.path, project: false },
        database: { path: ":memory:" },
        fs: { filewatcher: false },
        models: { fetch: false },
      },
      {
        overrides: [
          SessionSuggest.cacheNode.replace(makeGlobalNode({ service: SessionSuggest.Cache, layer: cache, deps: [] })),
        ],
      },
    )
    const request = (path: string, body?: unknown) =>
      Effect.promise(async () => {
        const response = await handler(
          new Request(`http://opencode.local${path}`, {
            method: body === undefined ? "GET" : "POST",
            headers: body === undefined ? undefined : { "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
        )
        return { status: response.status, body: (await response.json()) as Record<string, unknown> }
      })
    const created = yield* request("/api/session", { location: { directory: tmp.path } })
    const sessionID = Session.ID.make((created.body.data as { id: string }).id)

    expect(yield* request(`/api/session/${sessionID}/suggestions`)).toEqual({
      status: 200,
      body: { data: { suggestions: [] } },
    })
    cached.set(sessionID, { messageID, suggestions: ["Did a set of face pulls, 12 reps", "What's next?"] })
    expect(yield* request(`/api/session/${sessionID}/suggestions`)).toEqual({
      status: 200,
      body: { data: { messageID, suggestions: ["Did a set of face pulls, 12 reps", "What's next?"] } },
    })
    expect((yield* request(`/api/session/${Session.ID.create()}/suggestions`)).status).toBe(404)
  }),
)
