export * as Artifact from "./artifact.js"

import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { lookup } from "mime-types"
import {
  Capability,
  Content,
  CreateInput,
  Event,
  ID,
  Info,
  Provider,
  ProviderID,
  UpdateInput,
} from "@opencode/schema/artifact"
import type { SessionID } from "@opencode/schema/session-id"
import { Global } from "@opencode/util/global"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Clock, Context, Effect, Layer, Option, Schema, Semaphore } from "effect"
import { Bus } from "./bus.js"
import { Flag } from "./flag.js"
import { KV } from "./kv.js"
import { Location } from "./location.js"
import { Mime } from "./mime.js"
import { Session } from "./session.js"
import { State } from "./state.js"

export { Capability, Content, CreateInput, Event, ID, Info, Provider, ProviderID, UpdateInput }

export const LocalProviderID = ProviderID.make("local")
const ItemPrefix = "artifact:item:"

export interface ProviderCreateInput {
  readonly id: ID
  readonly title: string
  readonly entry: string
  readonly files: Readonly<Record<string, Uint8Array>>
  readonly sessionID?: SessionID
}

export interface ProviderUpdateInput {
  readonly title: string
  readonly entry: string
  readonly files: Readonly<Record<string, Uint8Array>>
  readonly sessionID?: SessionID
}

export interface ProviderResult {
  readonly url?: string
}

export interface ProviderImplementation {
  readonly id: ProviderID
  readonly name: string
  readonly capabilities: readonly Capability[]
  readonly prompt: string
  readonly create: (input: ProviderCreateInput) => Effect.Effect<ProviderResult, unknown>
  readonly read: (id: ID) => Effect.Effect<Readonly<Record<string, Uint8Array>>, unknown>
  readonly update: (id: ID, input: ProviderUpdateInput) => Effect.Effect<ProviderResult, unknown>
  readonly delete: (id: ID) => Effect.Effect<void, unknown>
}

export interface LocalFile {
  readonly bytes: Uint8Array
  readonly mime: string
}

/** One JSON document an artifact page saved through the data routes. */
export interface DataDoc {
  readonly doc: string
  readonly value: unknown
  readonly time: { readonly updated: number }
}

/** A data document holds at most this many bytes of JSON. */
export const DATA_DOC_MAX_BYTES = 64 * 1024
/** A collection holds at most this many documents. */
export const DATA_COLLECTION_MAX_DOCS = 1000
/** Collection and document names: a letter or digit first, then letters, digits, `_`, `-` or `.`; at most 64. */
const DATA_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u

/**
 * Where an artifact's saved data lives: beside its files, never inside them, so an update (which swaps the whole file
 * directory) keeps it and the view route never serves it. Each document is `<collection>/<doc>.json`.
 */
export const dataDirectory = (dataRoot: string, id: ID) => path.join(dataRoot, "artifacts", `${id}.data`)

export interface ProviderPrompts {
  readonly defaultProvider: {
    readonly id: ProviderID
    readonly name: string
    readonly capabilities: readonly Capability[]
    readonly prompt: string
  }
  readonly others: readonly {
    readonly id: ProviderID
    readonly name: string
    readonly capabilities: readonly Capability[]
  }[]
}

export class DisabledError extends Schema.TaggedError<DisabledError>()("Artifact.DisabledError", {}) {
  override get message() {
    return "Artifacts are disabled; set experimental.artifacts in config"
  }
}

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("Artifact.NotFoundError", {
  artifactID: ID,
}) {
  override get message() {
    return `Artifact not found: ${this.artifactID}`
  }
}

export class FileMissingError extends Schema.TaggedError<FileMissingError>()("Artifact.FileMissingError", {
  artifactID: ID,
  path: Schema.String,
}) {
  override get message() {
    return `Artifact file not found: ${this.path}`
  }
}

export class ProviderNotFoundError extends Schema.TaggedError<ProviderNotFoundError>()(
  "Artifact.ProviderNotFoundError",
  {
    providerID: ProviderID,
  },
) {
  override get message() {
    return `Artifact provider not found: ${this.providerID}`
  }
}

export class InvalidError extends Schema.TaggedError<InvalidError>()("Artifact.InvalidError", {
  reason: Schema.String,
  field: Schema.optional(Schema.String),
}) {
  override get message() {
    return this.reason
  }
}

export class ProviderError extends Schema.TaggedError<ProviderError>()("Artifact.ProviderError", {
  providerID: ProviderID,
  cause: Schema.Defect(),
}) {
  override get message() {
    return this.cause instanceof Error && this.cause.message
      ? `Artifact provider ${this.providerID} failed: ${this.cause.message}`
      : `Artifact provider ${this.providerID} failed`
  }
}

export type Error =
  | DisabledError
  | NotFoundError
  | FileMissingError
  | ProviderNotFoundError
  | InvalidError
  | ProviderError
  | Session.NotFoundError

export type Editor = {
  add: (provider: ProviderImplementation) => void
  remove: (id: ProviderID) => void
  default: {
    get: () => ProviderID | undefined
    set: (providerID: ProviderID | undefined) => void
  }
}

type Data = {
  readonly providers: Map<ProviderID, ProviderImplementation>
  selection?: ProviderID
}

export interface Interface extends State.Transformable<Editor> {
  readonly enabled: () => Effect.Effect<boolean>
  readonly providers: () => Effect.Effect<readonly Provider[], DisabledError>
  readonly prompts: () => Effect.Effect<ProviderPrompts>
  readonly list: (filter?: {
    readonly sessionID?: SessionID
    readonly provider?: ProviderID
  }) => Effect.Effect<readonly Info[], DisabledError | Session.NotFoundError>
  readonly create: (input: CreateInput) => Effect.Effect<Info, Error>
  readonly get: (id: ID) => Effect.Effect<Content, DisabledError | NotFoundError | ProviderNotFoundError | ProviderError>
  readonly info: (id: ID) => Effect.Effect<Info, DisabledError | NotFoundError>
  readonly update: (id: ID, input: UpdateInput) => Effect.Effect<Info, Error>
  readonly remove: (id: ID) => Effect.Effect<void, DisabledError | NotFoundError | ProviderError>
  readonly readLocalFile: (
    id: ID,
    subpath?: string,
  ) => Effect.Effect<LocalFile, DisabledError | NotFoundError | FileMissingError | InvalidError>
  /** Every document in one of the artifact's data collections, oldest update first. Empty when it has none. */
  readonly dataList: (id: ID, collection: string) => Effect.Effect<readonly DataDoc[], DisabledError | NotFoundError | InvalidError>
  readonly dataGet: (
    id: ID,
    collection: string,
    doc: string,
  ) => Effect.Effect<DataDoc, DisabledError | NotFoundError | FileMissingError | InvalidError>
  /** Saves `json` (JSON text, at most DATA_DOC_MAX_BYTES) as the document, replacing any earlier one. */
  readonly dataPut: (
    id: ID,
    collection: string,
    doc: string,
    json: string,
  ) => Effect.Effect<DataDoc, DisabledError | NotFoundError | InvalidError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Artifact") {}

const StoredRecord = Schema.Struct({
  info: Info,
  directory: Schema.String,
  projectID: Schema.String,
})
type StoredRecord = typeof StoredRecord.Type

const decodeStoredRecord = Schema.decodeUnknownOption(StoredRecord)
const encodeStoredRecord = Schema.encodeSync(StoredRecord)
const encoder = new TextEncoder()

/** Resolves the stored directory of an artifact for HTTP routes without an explicit location query. */
export const locate = (kv: KV.Interface, id: ID) =>
  kv.get(ItemPrefix + id).pipe(
    Effect.map((stored) => {
      if (stored === undefined) return undefined
      const decoded = decodeStoredRecord(stored)
      return Option.isSome(decoded) ? decoded.value.directory : undefined
    }),
  )

// The artifact service is location-scoped while artifact directories are global, so one lock per artifact
// is shared by every location in this process. It serializes directory swaps so two writes cannot move the
// same directory out from under each other.
const writeLocks = new Map<ID, Semaphore.Semaphore>()
const lockFor = (id: ID) => {
  const current = writeLocks.get(id)
  if (current) return current
  const created = Semaphore.makeUnsafe(1)
  writeLocks.set(id, created)
  return created
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const flags = yield* Flag.Service
    const global = yield* Global.Service
    const kv = yield* KV.Service
    const location = yield* Location.Service
    const sessions = yield* Session.Service

    const rootDir = path.join(global.data, "artifacts")
    const itemDir = (id: ID) => path.join(rootDir, id)
    const dataDir = (id: ID) => dataDirectory(global.data, id)
    const dataTarget = (id: ID, collection: string, doc?: string) =>
      Effect.gen(function* () {
        yield* requireEnabled()
        yield* requireRecord(id)
        yield* dataSegment(collection, "collection")
        if (doc !== undefined) yield* dataSegment(doc, "doc")
        return { dir: path.join(dataDir(id), collection) }
      })
    const requireRecord = (id: ID) =>
      loadProjectRecord(kv, id, location.project.id).pipe(
        Effect.flatMap((existing) =>
          existing ? Effect.succeed(existing) : Effect.fail(new NotFoundError({ artifactID: id })),
        ),
      )

    const localProvider: ProviderImplementation = {
      id: LocalProviderID,
      name: "Local",
      capabilities: ["static"],
      prompt:
        "Artifacts are served as HTML by this OpenCode server. Only people who can reach this server can open them.",
      create: (input) =>
        lockFor(input.id).withPermit(
          replaceDirectoryFiles(itemDir(input.id), input.files).pipe(Effect.as({ url: viewURL(input.id) })),
        ),
      read: (id) => lockFor(id).withPermit(readDirectoryFiles(itemDir(id))),
      update: (id, input) =>
        lockFor(id).withPermit(
          replaceDirectoryFiles(itemDir(id), input.files).pipe(Effect.as({ url: viewURL(id) })),
        ),
      delete: (id) =>
        lockFor(id).withPermit(Effect.promise(() => fs.rm(itemDir(id), { recursive: true, force: true }))),
    }

    const snapshotProviders = (data: Data) =>
      Array.from(data.providers.values(), (provider) => ({
        id: provider.id,
        name: provider.name,
        capabilities: provider.capabilities,
        selection: data.selection,
      })).toSorted((a, b) => a.id.localeCompare(b.id))

    const state = State.create<Data, Editor>({
      initial: () => ({
        providers: new Map([[LocalProviderID, localProvider]]),
      }),
      editor: (draft) => ({
        add: (provider) => {
          draft.providers.set(provider.id, provider)
        },
        remove: (id) => {
          if (id === LocalProviderID) return
          draft.providers.delete(id)
          if (draft.selection === id) draft.selection = undefined
        },
        default: {
          get: () => draft.selection,
          set: (providerID) => {
            draft.selection = providerID
          },
        },
      }),
      notify: State.changes(snapshotProviders, () => bus.publish(Event.Updated, {}).pipe(Effect.asVoid)),
    })

    const isEnabled = Effect.fn("Artifact.enabled")(() => flags.enabled("artifacts"))

    const requireEnabled = () =>
      isEnabled().pipe(Effect.flatMap((on) => (on ? Effect.void : Effect.fail(new DisabledError()))))

    const activeDefaultID = () => {
      const data = state.get()
      return data.selection && data.providers.has(data.selection) ? data.selection : LocalProviderID
    }

    const resolveProvider = (requested?: ProviderID) => {
      const data = state.get()
      const target = requested ?? activeDefaultID()
      const found = data.providers.get(target)
      return found ? Effect.succeed(found) : Effect.fail(new ProviderNotFoundError({ providerID: target }))
    }

    const checkSession = (sessionID?: SessionID) =>
      sessionID === undefined ? Effect.void : sessions.get(sessionID).pipe(Effect.asVoid)

    return Service.of({
      transform: state.transform,
      reload: state.reload,
      enabled: isEnabled,
      providers: Effect.fn("Artifact.providers")(function* () {
        yield* requireEnabled()
        const defaultID = activeDefaultID()
        return Array.from(state.get().providers.values(), (provider) =>
          Provider.make({
            id: provider.id,
            name: provider.name,
            capabilities: [...provider.capabilities],
            default: provider.id === defaultID,
          }),
        ).toSorted((a, b) => Number(b.default) - Number(a.default) || a.name.localeCompare(b.name))
      }),
      prompts: Effect.fn("Artifact.prompts")(function* () {
        const defaultID = activeDefaultID()
        const defaultProvider = state.get().providers.get(defaultID) ?? localProvider
        const others = Array.from(state.get().providers.values())
          .filter((item) => item.id !== defaultProvider.id)
          .toSorted((a, b) => a.name.localeCompare(b.name))
          .map((item) => ({ id: item.id, name: item.name, capabilities: item.capabilities }))
        return {
          defaultProvider: {
            id: defaultProvider.id,
            name: defaultProvider.name,
            capabilities: defaultProvider.capabilities,
            prompt: defaultProvider.prompt,
          },
          others,
        }
      }),
      list: Effect.fn("Artifact.list")(function* (filter) {
        yield* requireEnabled()
        if (filter?.sessionID !== undefined) yield* checkSession(filter.sessionID)
        const items = yield* scanProjectInfos(kv, location.project.id)
        return items
          .filter(
            (item) =>
              (filter?.sessionID === undefined || item.sessionID === filter.sessionID) &&
              (filter?.provider === undefined || item.provider === filter.provider),
          )
          .toSorted((a, b) => b.time.updated - a.time.updated || b.id.localeCompare(a.id))
      }),
      create: Effect.fn("Artifact.create")(function* (input) {
        yield* requireEnabled()
        yield* checkSession(input.sessionID)
        const title = input.title.trim()
        if (!title) return yield* new InvalidError({ reason: "Artifact title must not be empty", field: "title" })
        const files = yield* normalizeFiles(encodeStringFiles(input.files))
        const entry = yield* resolveEntry(files, input.entry)
        const provider = yield* resolveProvider(input.provider)
        const id = ID.create()
        const now = yield* Clock.currentTimeMillis
        const created = yield* provider
          .create({ id, title, entry, files, sessionID: input.sessionID })
          .pipe(Effect.mapError((cause) => new ProviderError({ providerID: provider.id, cause })))
        const info = Info.make({
          id,
          provider: provider.id,
          ...(input.sessionID === undefined ? {} : { sessionID: input.sessionID }),
          title,
          entry,
          url: created.url ?? viewURL(id),
          time: { created: now, updated: now },
        })
        yield* kv.set(
          ItemPrefix + id,
          encodeStoredRecord({
            info,
            directory: location.directory,
            projectID: location.project.id,
          }),
        )
        return info
      }),
      info: Effect.fn("Artifact.info")(function* (id) {
        yield* requireEnabled()
        const existing = yield* requireRecord(id)
        return existing.info
      }),
      get: Effect.fn("Artifact.get")(function* (id) {
        yield* requireEnabled()
        const existing = yield* requireRecord(id)
        const provider = yield* resolveProvider(existing.info.provider)
        const raw = yield* provider
          .read(id)
          .pipe(Effect.mapError((cause) => new ProviderError({ providerID: provider.id, cause })))
        return Content.make({
          info: existing.info,
          files: decodeReadFiles(raw),
        })
      }),
      update: Effect.fn("Artifact.update")(function* (id, input) {
        yield* requireEnabled()
        yield* checkSession(input.sessionID)
        const existing = yield* requireRecord(id)
        const title = input.title === undefined ? existing.info.title : input.title.trim()
        if (!title) return yield* new InvalidError({ reason: "Artifact title must not be empty", field: "title" })
        const files = yield* normalizeFiles(encodeStringFiles(input.files))
        const entry = yield* resolveEntry(
          files,
          input.entry ?? (files[existing.info.entry] ? existing.info.entry : undefined),
        )
        const provider = yield* resolveProvider(existing.info.provider)
        const now = yield* Clock.currentTimeMillis
        const sessionID = input.sessionID ?? existing.info.sessionID
        const updated = yield* provider
          .update(id, { title, entry, files, sessionID })
          .pipe(Effect.mapError((cause) => new ProviderError({ providerID: provider.id, cause })))
        const info = Info.make({
          id,
          provider: existing.info.provider,
          ...(sessionID === undefined ? {} : { sessionID }),
          title,
          entry,
          url: updated.url ?? existing.info.url,
          time: { created: existing.info.time.created, updated: now },
        })
        yield* kv.set(
          ItemPrefix + id,
          encodeStoredRecord({
            info,
            directory: existing.directory,
            projectID: existing.projectID,
          }),
        )
        return info
      }),
      remove: Effect.fn("Artifact.remove")(function* (id) {
        yield* requireEnabled()
        const existing = yield* requireRecord(id)
        const provider = state.get().providers.get(existing.info.provider)
        if (provider) {
          yield* provider
            .delete(id)
            .pipe(Effect.mapError((cause) => new ProviderError({ providerID: provider.id, cause })))
        }
        yield* kv.remove(ItemPrefix + id)
        // Saved data belongs to the artifact, whichever provider hosts its files.
        yield* Effect.promise(() => fs.rm(dataDir(id), { recursive: true, force: true }))
      }),
      readLocalFile: Effect.fn("Artifact.readLocalFile")(function* (id, subpath) {
        yield* requireEnabled()
        const existing = yield* requireRecord(id)
        if (existing.info.provider !== LocalProviderID) {
          return yield* new InvalidError({
            reason: `Artifact ${id} is hosted by provider "${existing.info.provider}", not the local server`,
            field: "artifactID",
          })
        }
        const requested = subpath?.trim() ? yield* normalizePath(subpath) : existing.info.entry
        const target = path.join(itemDir(id), ...requested.split("/"))
        const exists = yield* Effect.promise(() =>
          fs
            .stat(target)
            .then((stat) => stat.isFile())
            .catch(() => false),
        )
        if (!exists) return yield* new FileMissingError({ artifactID: id, path: requested })
        const bytes = yield* Effect.promise(() => fs.readFile(target).then((buf) => new Uint8Array(buf)))
        return { bytes, mime: detectFileMime(requested, bytes) }
      }),
      dataList: Effect.fn("Artifact.dataList")(function* (id, collection) {
        const { dir } = yield* dataTarget(id, collection)
        return yield* Effect.promise(() => readDataCollection(dir))
      }),
      dataGet: Effect.fn("Artifact.dataGet")(function* (id, collection, doc) {
        const { dir } = yield* dataTarget(id, collection, doc)
        const found = yield* Effect.promise(() => readDataDoc(dir, doc))
        if (!found) return yield* new FileMissingError({ artifactID: id, path: `${collection}/${doc}` })
        return found
      }),
      dataPut: Effect.fn("Artifact.dataPut")(function* (id, collection, doc, json) {
        const { dir } = yield* dataTarget(id, collection, doc)
        const bytes = encoder.encode(json)
        if (bytes.length > DATA_DOC_MAX_BYTES)
          return yield* new InvalidError({
            reason: `Artifact data document is ${bytes.length} bytes; the limit is ${DATA_DOC_MAX_BYTES}`,
            field: "body",
          })
        const value = yield* Effect.try({
          try: () => JSON.parse(json) as unknown,
          catch: () => new InvalidError({ reason: "Artifact data document must be JSON", field: "body" }),
        })
        return yield* lockFor(id).withPermit(
          Effect.gen(function* () {
            const file = path.join(dir, `${doc}.json`)
            const exists = yield* Effect.promise(() =>
              fs
                .stat(file)
                .then((stat) => stat.isFile())
                .catch(() => false),
            )
            if (!exists && (yield* Effect.promise(() => countDataDocs(dir))) >= DATA_COLLECTION_MAX_DOCS)
              return yield* new InvalidError({
                reason: `Artifact data collection ${collection} already holds ${DATA_COLLECTION_MAX_DOCS} documents`,
                field: "doc",
              })
            const updated = yield* Effect.promise(() => writeDataDoc(dir, file, bytes))
            return { doc, value, time: { updated } } satisfies DataDoc
          }),
        )
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Bus.node, Flag.node, Global.node, KV.node, Location.node, Session.node],
})

function dataSegment(value: string, field: "collection" | "doc") {
  return DATA_SEGMENT.test(value)
    ? Effect.void
    : Effect.fail(
        new InvalidError({
          reason: `Artifact data ${field} must be 1-64 letters, digits, "_", "-" or ".", starting with a letter or digit`,
          field,
        }),
      )
}

async function readDataDoc(dir: string, doc: string): Promise<DataDoc | undefined> {
  const file = path.join(dir, `${doc}.json`)
  const read = await Promise.all([fs.readFile(file, "utf8"), fs.stat(file)]).catch(() => undefined)
  if (!read) return undefined
  try {
    return { doc, value: JSON.parse(read[0]) as unknown, time: { updated: Math.floor(read[1].mtimeMs) } }
  } catch {
    return undefined
  }
}

async function readDataCollection(dir: string) {
  const names = await fs.readdir(dir).catch(() => [] as string[])
  const docs = await Promise.all(
    names
      .filter((name) => name.endsWith(".json") && DATA_SEGMENT.test(name.slice(0, -5)))
      .map((name) => readDataDoc(dir, name.slice(0, -5))),
  )
  return docs
    .filter((doc) => doc !== undefined)
    .toSorted((a, b) => a.time.updated - b.time.updated || a.doc.localeCompare(b.doc))
}

async function countDataDocs(dir: string) {
  const names = await fs.readdir(dir).catch(() => [] as string[])
  return names.filter((name) => name.endsWith(".json")).length
}

/** Writes beside the target and renames over it, so a reader never sees half a document. Returns the new mtime. */
async function writeDataDoc(dir: string, file: string, bytes: Uint8Array) {
  await fs.mkdir(dir, { recursive: true })
  const staging = `${file}.${randomUUID()}.tmp`
  try {
    await fs.writeFile(staging, bytes)
    await fs.rename(staging, file)
  } catch (err) {
    await fs.rm(staging, { force: true }).catch(() => undefined)
    throw err
  }
  return Math.floor((await fs.stat(file)).mtimeMs)
}

function encodeStringFiles(files: Readonly<Record<string, string>>) {
  return Object.fromEntries(Object.entries(files).map(([filePath, content]) => [filePath, encoder.encode(content)]))
}

function decodeReadFiles(files: Readonly<Record<string, Uint8Array>>) {
  const decoder = new TextDecoder()
  return Object.fromEntries(Object.entries(files).map(([filePath, bytes]) => [filePath, decoder.decode(bytes)]))
}

function detectFileMime(filePath: string, bytes: Uint8Array) {
  const byName = lookup(filePath)
  if (typeof byName === "string") {
    return byName.startsWith("text/") || byName === "application/javascript" || byName === "application/json"
      ? `${byName}; charset=utf-8`
      : byName
  }
  return Mime.detect(bytes)
}

function normalizePath(raw: string): Effect.Effect<string, InvalidError> {
  const trimmed = raw
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/u, "")
    .replace(/^\/+/u, "")
  if (!trimmed || trimmed.includes("\0")) {
    return Effect.fail(
      new InvalidError({ reason: `Invalid artifact file path: ${JSON.stringify(raw)}`, field: "files" }),
    )
  }
  const segments = trimmed.split("/")
  if (segments.some((part) => !part || part === "." || part === "..")) {
    return Effect.fail(
      new InvalidError({ reason: `Artifact file path must stay relative: ${JSON.stringify(raw)}`, field: "files" }),
    )
  }
  return Effect.succeed(segments.join("/"))
}

function normalizeFiles(files: Readonly<Record<string, Uint8Array>>) {
  return Effect.gen(function* () {
    const entries = Object.entries(files)
    if (entries.length === 0) {
      return yield* new InvalidError({ reason: "Artifact must include at least one file", field: "files" })
    }
    const normalized = new Map<string, Uint8Array>()
    for (const [rawPath, content] of entries) {
      const clean = yield* normalizePath(rawPath)
      normalized.set(clean, content)
    }
    return Object.fromEntries(normalized)
  })
}

function resolveEntry(files: Readonly<Record<string, Uint8Array>>, requested?: string) {
  if (requested !== undefined) {
    return normalizePath(requested).pipe(
      Effect.flatMap((clean) =>
        files[clean] !== undefined
          ? Effect.succeed(clean)
          : Effect.fail(new InvalidError({ reason: `Entry file not found in files: ${clean}`, field: "entry" })),
      ),
    )
  }
  if (files["index.html"] !== undefined) return Effect.succeed("index.html")
  if (files["index.md"] !== undefined) return Effect.succeed("index.md")
  const keys = Object.keys(files)
  if (keys.length === 1 && keys[0] !== undefined) return Effect.succeed(keys[0])
  return Effect.fail(
    new InvalidError({
      reason: 'Include "index.html" or "index.md", or specify "entry" when publishing multiple files',
      field: "entry",
    }),
  )
}

function viewURL(id: ID) {
  return `/api/experimental/artifacts/${encodeURIComponent(id)}/view/`
}

function loadProjectRecord(kv: KV.Interface, id: ID, projectID: string) {
  return kv.get(ItemPrefix + id).pipe(
    Effect.map((stored) => {
      if (stored === undefined) return undefined
      const decoded = Option.getOrUndefined(decodeStoredRecord(stored))
      return decoded?.projectID === projectID ? decoded : undefined
    }),
  )
}

function scanProjectInfos(kv: KV.Interface, projectID: string) {
  return KV.scanAll(kv, ItemPrefix, 500).pipe(
    Effect.map((entries) =>
      entries.flatMap((entry) => {
        const decoded = decodeStoredRecord(entry.value)
        return Option.isSome(decoded) && decoded.value.projectID === projectID ? [decoded.value.info] : []
      }),
    ),
  )
}

function replaceDirectoryFiles(baseDir: string, files: Readonly<Record<string, Uint8Array>>) {
  return Effect.tryPromise(async () => {
    const parent = path.dirname(baseDir)
    await fs.mkdir(parent, { recursive: true })
    const nonce = randomUUID()
    const staging = `${baseDir}.staging-${nonce}`
    const backup = `${baseDir}.backup-${nonce}`
    try {
      await fs.mkdir(staging, { recursive: true })
      await Promise.all(
        Object.entries(files).map(async ([rel, bytes]) => {
          const dest = path.join(staging, ...rel.split("/"))
          await fs.mkdir(path.dirname(dest), { recursive: true })
          await fs.writeFile(dest, bytes)
        }),
      )
      const hadExisting = await fs
        .stat(baseDir)
        .then(() => true)
        .catch(() => false)
      if (hadExisting) await fs.rename(baseDir, backup)
      try {
        await fs.rename(staging, baseDir)
      } catch (err) {
        if (hadExisting) await fs.rename(backup, baseDir).catch(() => undefined)
        throw err
      }
      if (hadExisting) await fs.rm(backup, { recursive: true, force: true }).catch(() => undefined)
    } catch (err) {
      await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined)
      throw err
    }
  })
}

function readDirectoryFiles(baseDir: string) {
  return Effect.promise(async () => {
    const out: Record<string, Uint8Array> = {}
    const walk = async (current: string, prefix: string): Promise<void> => {
      const entries = await fs.readdir(current, { withFileTypes: true }).catch(() => [])
      await Promise.all(
        entries.map(async (entry) => {
          const rel = prefix ? `${prefix}/${entry.name}` : entry.name
          const full = path.join(current, entry.name)
          if (entry.isDirectory()) return walk(full, rel)
          if (entry.isFile()) out[rel] = new Uint8Array(await fs.readFile(full))
        }),
      )
    }
    await walk(baseDir, "")
    return out
  })
}
