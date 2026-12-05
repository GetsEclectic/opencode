import { Artifact } from "@opencode/core/artifact"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import {
  ArtifactNotFoundError,
  FileNotFoundError,
  ForbiddenError,
  InvalidRequestError,
  ProviderNotFoundError,
  ServiceUnavailableError,
} from "@opencode/protocol/errors"
import { Effect } from "effect"
import { type HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiSchema } from "effect/http-api"
import { locationErrors, requestRef, response } from "../location"
import { missingSession } from "./session-error"
import { ServerAuth } from "../auth"

/** `artifacts.*` in the `server.experimental` group. Every route needs experimental.artifacts in the resolved Location. */
export const makeArtifact = Effect.gen(function* () {
  const locations = yield* LocationServiceMap.Service
  const sessions = yield* Session.Service
  const kv = yield* KV.Service
  const auth = yield* ServerAuth.Config

  const explicitDirectory = (
    request: HttpServerRequest.HttpServerRequest,
    location?: { readonly directory?: string; readonly workspace?: string },
  ) => {
    if (location?.directory !== undefined) return location.directory
    const query = new URL(request.url, "http://localhost").searchParams.get("location[directory]")
    if (query) return query
    const header = request.headers["x-opencode-directory"]
    if (!header) return undefined
    try {
      return decodeURIComponent(header)
    } catch {
      return header
    }
  }

  const resolveLocation = (
    request: HttpServerRequest.HttpServerRequest,
    options: {
      readonly location?: { readonly directory?: string; readonly workspace?: string }
      readonly sessionID?: Session.ID
      readonly artifactID?: Artifact.ID
    },
  ) =>
    Effect.gen(function* () {
      const requestedDir = explicitDirectory(request, options.location)
      if (requestedDir !== undefined) {
        return Location.Ref.make({ directory: AbsolutePath.make(requestedDir) })
      }
      if (options.sessionID !== undefined) {
        const session = yield* sessions.get(options.sessionID).pipe(Effect.mapError(missingSession))
        return session.location
      }
      if (options.artifactID !== undefined) {
        const directory = yield* Artifact.locate(kv, options.artifactID)
        if (directory !== undefined) {
          return Location.Ref.make({ directory: AbsolutePath.make(directory) })
        }
      }
      return requestRef(request)
    })

  const inLocation = <A, E>(
    request: HttpServerRequest.HttpServerRequest,
    options: {
      readonly location?: { readonly directory?: string; readonly workspace?: string }
      readonly sessionID?: Session.ID
      readonly artifactID?: Artifact.ID
    },
    effect: Effect.Effect<A, E, Artifact.Service | Location.Service>,
  ) =>
    Effect.gen(function* () {
      const ref = yield* resolveLocation(request, options)
      return yield* effect.pipe(Effect.provide(locations.get(ref)), locationErrors)
    })

  const mapCommon = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.catchTags({
        "Artifact.DisabledError": (error: Artifact.DisabledError) =>
          Effect.fail(new ForbiddenError({ message: error.message })),
        "Artifact.NotFoundError": (error: Artifact.NotFoundError) =>
          Effect.fail(new ArtifactNotFoundError({ artifactID: error.artifactID, message: error.message })),
        "Artifact.ProviderNotFoundError": (error: Artifact.ProviderNotFoundError) =>
          Effect.fail(new ProviderNotFoundError({ providerID: error.providerID, message: error.message })),
        "Artifact.InvalidError": (error: Artifact.InvalidError) =>
          Effect.fail(
            new InvalidRequestError({ message: error.message, kind: "artifact_invalid", field: error.field }),
          ),
        "Artifact.ProviderError": (error: Artifact.ProviderError) =>
          Effect.fail(new ServiceUnavailableError({ message: error.message, service: error.providerID })),
        "Session.NotFoundError": (error: Session.NotFoundError) => Effect.fail(missingSession(error)),
      } as never),
    )

  return {
    providers: (
      query: { readonly location?: { readonly directory?: string } },
      request: HttpServerRequest.HttpServerRequest,
    ) =>
      inLocation(
        request,
        { location: query.location },
        Effect.gen(function* () {
          const artifacts = yield* Artifact.Service
          return yield* response(artifacts.providers())
        }),
      ).pipe(mapCommon),

    list: (
      query: {
        readonly location?: { readonly directory?: string }
        readonly sessionID?: Session.ID
        readonly provider?: Artifact.ProviderID
      },
      request: HttpServerRequest.HttpServerRequest,
    ) =>
      inLocation(
        request,
        { location: query.location, sessionID: query.sessionID },
        Effect.gen(function* () {
          const artifacts = yield* Artifact.Service
          return yield* response(artifacts.list({ sessionID: query.sessionID, provider: query.provider }))
        }),
      ).pipe(mapCommon),

    create: (
      query: { readonly location?: { readonly directory?: string } },
      payload: Artifact.CreateInput,
      request: HttpServerRequest.HttpServerRequest,
    ) =>
      inLocation(
        request,
        { location: query.location, sessionID: payload.sessionID },
        Effect.gen(function* () {
          const artifacts = yield* Artifact.Service
          return yield* response(artifacts.create(payload))
        }),
      ).pipe(mapCommon),

    get: (
      artifactID: Artifact.ID,
      query: { readonly location?: { readonly directory?: string } },
      request: HttpServerRequest.HttpServerRequest,
    ) =>
      inLocation(
        request,
        { location: query.location, artifactID },
        Effect.gen(function* () {
          const artifacts = yield* Artifact.Service
          return yield* response(artifacts.get(artifactID))
        }),
      ).pipe(mapCommon),

    update: (
      artifactID: Artifact.ID,
      query: { readonly location?: { readonly directory?: string } },
      payload: Artifact.UpdateInput,
      request: HttpServerRequest.HttpServerRequest,
    ) =>
      inLocation(
        request,
        { location: query.location, sessionID: payload.sessionID, artifactID },
        Effect.gen(function* () {
          const artifacts = yield* Artifact.Service
          return yield* response(artifacts.update(artifactID, payload))
        }),
      ).pipe(mapCommon),

    remove: (
      artifactID: Artifact.ID,
      query: { readonly location?: { readonly directory?: string } },
      request: HttpServerRequest.HttpServerRequest,
    ) =>
      inLocation(
        request,
        { location: query.location, artifactID },
        Effect.gen(function* () {
          const artifacts = yield* Artifact.Service
          yield* artifacts.remove(artifactID)
          return HttpApiSchema.NoContent.make()
        }),
      ).pipe(mapCommon),

    view: (
      artifactID: Artifact.ID,
      query: { readonly location?: { readonly directory?: string } },
      request: HttpServerRequest.HttpServerRequest,
    ) =>
      inLocation(
        request,
        { location: query.location, artifactID },
        Effect.gen(function* () {
          const artifacts = yield* Artifact.Service
          const parsed = new URL(request.url, "http://localhost")
          const prefix = `/api/experimental/artifacts/${encodeURIComponent(artifactID)}/view`
          if (parsed.pathname === prefix) {
            yield* artifacts.info(artifactID)
            return HttpServerResponse.empty({
              status: 308,
              headers: { location: `${prefix}/${parsed.search}` },
            })
          }
          const subpath = extractViewSubpath(request.url, artifactID)
          const file = yield* artifacts.readLocalFile(artifactID, subpath).pipe(
            Effect.catchTag("Artifact.FileMissingError", (error) =>
              Effect.fail(new FileNotFoundError({ path: error.path, message: error.message })),
            ),
          )
          const bytes = file.mime.startsWith("text/html")
            ? withDataShim(file.bytes, artifactID, ServerAuth.issueArtifactDataToken(auth, artifactID))
            : file.bytes
          return HttpServerResponse.uint8Array(bytes, {
            status: 200,
            contentType: file.mime,
            headers: {
              "access-control-allow-origin": "*",
              "cache-control": "private, no-cache",
              "content-security-policy": "sandbox allow-scripts",
              "x-content-type-options": "nosniff",
            },
          })
        }),
      ).pipe(mapCommon),

    dataList: (
      params: { readonly artifactID: Artifact.ID; readonly collection: string },
      query: { readonly location?: { readonly directory?: string } },
      request: HttpServerRequest.HttpServerRequest,
    ) =>
      dataResponse(
        inLocation(
          request,
          { location: query.location, artifactID: params.artifactID },
          Effect.gen(function* () {
            const artifacts = yield* Artifact.Service
            return yield* artifacts.dataList(params.artifactID, params.collection)
          }),
        ).pipe(mapCommon),
      ),

    dataGet: (
      params: { readonly artifactID: Artifact.ID; readonly collection: string; readonly doc: string },
      query: { readonly location?: { readonly directory?: string } },
      request: HttpServerRequest.HttpServerRequest,
    ) =>
      dataResponse(
        inLocation(
          request,
          { location: query.location, artifactID: params.artifactID },
          Effect.gen(function* () {
            const artifacts = yield* Artifact.Service
            return yield* artifacts.dataGet(params.artifactID, params.collection, params.doc).pipe(
              Effect.catchTag("Artifact.FileMissingError", (error) =>
                Effect.fail(new FileNotFoundError({ path: error.path, message: error.message })),
              ),
            )
          }),
        ).pipe(mapCommon),
      ),

    dataPut: (
      params: { readonly artifactID: Artifact.ID; readonly collection: string; readonly doc: string },
      query: { readonly location?: { readonly directory?: string } },
      request: HttpServerRequest.HttpServerRequest,
    ) =>
      dataResponse(
        Effect.gen(function* () {
          // Refuse an oversized body before reading it; the service checks the exact size of what it reads.
          if (Number(request.headers["content-length"] ?? 0) > Artifact.DATA_DOC_MAX_BYTES)
            return yield* new InvalidRequestError({
              message: `Artifact data documents are limited to ${Artifact.DATA_DOC_MAX_BYTES} bytes`,
              kind: "artifact_invalid",
              field: "body",
            })
          const text = yield* request.text.pipe(
            Effect.mapError(() => new InvalidRequestError({ message: "Could not read the request body", kind: "artifact_invalid", field: "body" })),
          )
          return yield* inLocation(
            request,
            { location: query.location, artifactID: params.artifactID },
            Effect.gen(function* () {
              const artifacts = yield* Artifact.Service
              return yield* artifacts.dataPut(params.artifactID, params.collection, params.doc, text)
            }),
          ).pipe(mapCommon)
        }),
      ),
  }
})

// Artifact pages call the data routes from an opaque origin, so every answer, failures included, is readable there.
const dataHeaders = { "access-control-allow-origin": "*", "cache-control": "no-store" }

const dataStatus: Record<string, number> = {
  ArtifactNotFoundError: 404,
  FileNotFoundError: 404,
  ForbiddenError: 403,
  InvalidRequestError: 400,
  LocationNotFoundError: 404,
}

function dataResponse<A, E>(effect: Effect.Effect<A, E>) {
  return effect.pipe(
    Effect.map((body) => HttpServerResponse.jsonUnsafe(body, { status: 200, headers: dataHeaders })),
    Effect.catch((error: unknown) => {
      const tag = typeof error === "object" && error !== null && "_tag" in error ? String(error._tag) : "Error"
      const message = error instanceof Error ? error.message : String(error)
      return Effect.succeed(
        HttpServerResponse.jsonUnsafe(
          { _tag: tag, message },
          { status: dataStatus[tag] ?? 503, headers: dataHeaders },
        ),
      )
    }),
  )
}

/**
 * Gives an artifact's HTML a `window.opencodeArtifact` before any of its own scripts run. Its `db` saves and reads JSON
 * documents through the data routes with this artifact's data token, never the server's credential. Requests stay
 * CORS-simple (token in the query, text/plain body), so the sandboxed page needs no preflight.
 */
export function withDataShim(bytes: Uint8Array, artifactID: string, token: string | undefined) {
  const config = JSON.stringify({ id: artifactID, token: token ?? null }).replaceAll("<", "\\u003c")
  const script = `<script>(()=>{const c=${config};const m=location.pathname.match(/^(.*?\\/api\\/experimental\\/artifacts\\/)/);const base=(m?m[1]:"/api/experimental/artifacts/")+encodeURIComponent(c.id)+"/data/";const url=(p)=>{const u=new URL(base+p.map(encodeURIComponent).join("/"),location.href);if(c.token)u.searchParams.set("token",c.token);return u};const call=async(p,init)=>{const r=await fetch(url(p),init);const b=await r.json().catch(()=>null);if(!r.ok)throw new Error((b&&b.message)||("HTTP "+r.status));return b};Object.defineProperty(window,"opencodeArtifact",{value:Object.freeze({id:c.id,db:Object.freeze({put:(col,doc,value)=>call([col,doc],{method:"POST",headers:{"content-type":"text/plain"},body:JSON.stringify(value)}),get:(col,doc)=>call([col,doc]).catch((e)=>{if(/not found/i.test(e.message))return null;throw e}),list:(col)=>call([col])})})})})()</script>`
  const html = new TextDecoder().decode(bytes)
  const doctype = /^\uFEFF?\s*(?:<!--[\s\S]*?-->\s*)*<!doctype[^>]*>/iu.exec(html)
  const at = doctype ? doctype[0].length : 0
  return new TextEncoder().encode(html.slice(0, at) + script + html.slice(at))
}

function extractViewSubpath(url: string, artifactID: Artifact.ID) {
  const pathname = new URL(url, "http://localhost").pathname
  const prefix = `/api/experimental/artifacts/${encodeURIComponent(artifactID)}/view/`
  if (!pathname.startsWith(prefix)) return undefined
  const raw = pathname.slice(prefix.length)
  if (!raw) return undefined
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}
