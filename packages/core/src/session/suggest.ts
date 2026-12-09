export * as SessionSuggest from "./suggest.js"

import { isDeepStrictEqual } from "node:util"
import { AI, Message, SystemPart } from "@opencode/ai/effect"
import { Api } from "@opencode/ai/internal"
import type { Entry as ConfigEntry } from "@opencode/schema/config"
import { SessionSuggestionsEvent } from "@opencode/schema/session-suggestions-event"
import { makeGlobalNode, makeLocationNode } from "@opencode/util/effect/app-node"
import { TextBoundary } from "@opencode/util/text-boundary"
import { Cause, Context, Effect, FiberMap, Layer, Stream } from "effect"
import { Agent } from "../agent.js"
import { Bus } from "../bus.js"
import { Config } from "../config.js"
import { aiClient } from "../effect/app-node-platform.js"
import { Location } from "../location.js"
import { SessionContext } from "./context.js"
import { SessionEvent } from "./event.js"
import type { SessionMessage } from "./message.js"
import type { SessionRunnerModel } from "./runner/model.js"
import type { SessionSchema } from "./schema.js"
import { SessionStore } from "./store.js"
import { SessionUsage } from "./usage.js"

export const MAX = SessionSuggestionsEvent.MAX
/** Suggestions longer than this are explanations or answers, not something the user would type. */
const MAX_SUGGESTION_LENGTH = 100
/** How many recent user and assistant messages the model sees. */
const RECENT_MESSAGES = 6
const MAX_USER_LENGTH = 1_500
const MAX_ASSISTANT_LENGTH = 2_500
const MAX_CONTEXT_LENGTH = 7_000

export interface Suggestions {
  /** The assistant message the suggestions follow. */
  readonly messageID?: SessionMessage.ID
  readonly suggestions: readonly string[]
}

export const empty: Suggestions = { suggestions: [] }

// Replies that save no typing and say nothing about the conversation.
const FILLER = /^(?:ok(?:ay)?|thanks?(?: you)?|thx|great|cool|nice|sounds good|got it|perfect|yes|no|sure)[\s.!]*$/i
const PREFIX = /^(?:[-*\u2022>]+\s*|\(?\d{1,2}[.):]\s*|(?:suggestion|reply|option)\s*\d*\s*[:.-]\s*)/i
const QUOTES: ReadonlyArray<readonly [string, string]> = [
  ['"', '"'],
  ["'", "'"],
  ["\u201c", "\u201d"],
  ["\u2018", "\u2019"],
  ["`", "`"],
]

const unquote = (value: string) => {
  let text = value.trim()
  for (let changed = true; changed; ) {
    changed = false
    for (const [open, close] of QUOTES)
      if (text.length >= 2 && text.startsWith(open) && text.endsWith(close)) {
        text = text.slice(open.length, -close.length).trim()
        changed = true
      }
  }
  return text
}

const fromJson = (text: string): unknown[] | undefined => {
  const start = text.search(/[[{]/)
  if (start === -1) return
  const close = text[start] === "[" ? "]" : "}"
  const end = text.lastIndexOf(close)
  if (end <= start) return
  try {
    const value: unknown = JSON.parse(text.slice(start, end + 1))
    if (Array.isArray(value)) return value
    if (value && typeof value === "object") {
      const list = Object.values(value).find(Array.isArray)
      if (list) return list
    }
  } catch {
    return
  }
}

/**
 * Reads up to three distinct suggestions from a model reply: one per line, a JSON array, or an object holding one,
 * with list markers, labels, quotes and intro lines such as "Here are some replies:" removed.
 */
export function parse(reply: string): string[] {
  const text = reply.replace(/```[a-z]*\n?/gi, "").trim()
  const candidates = fromJson(text)?.flatMap((item) => (typeof item === "string" ? [item] : [])) ?? text.split(/\r?\n/)
  const seen = new Set<string>()
  const result: string[] = []
  for (const candidate of candidates) {
    const line = unquote(unquote(candidate).replace(PREFIX, "").replace(/,$/, ""))
    if (!line || line.endsWith(":") || line.length > MAX_SUGGESTION_LENGTH || FILLER.test(line)) continue
    const key = line
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim()
    if (!key || seen.has(key)) continue
    seen.add(key)
    result.push(line)
    if (result.length === MAX) break
  }
  return result
}

/** Renders the recent conversation the model predicts from, oldest first, within a character budget. */
export function transcript(messages: readonly SessionMessage.Info[]) {
  const recent = messages
    .flatMap((message) => {
      if (message.type === "user") {
        const text = message.text.trim()
        return text ? [`User: ${TextBoundary.head(text, MAX_USER_LENGTH)}`] : []
      }
      if (message.type !== "assistant") return []
      const text = message.content
        .flatMap((part) => (part.type === "text" ? [part.text.trim()] : []))
        .filter(Boolean)
        .join("\n")
      // The end of a reply carries the question or next step the user answers.
      return text ? [`Assistant: ${TextBoundary.tail(text, MAX_ASSISTANT_LENGTH)}`] : []
    })
    .slice(-RECENT_MESSAGES)
    .join("\n\n")
  return TextBoundary.tail(recent, MAX_CONTEXT_LENGTH)
}

export const prompt = (conversation: string) =>
  `Here is the recent conversation:\n\n<conversation>\n${conversation}\n</conversation>\n\nReply with only the user's most likely next messages, one per line.`

/** Latest suggestions per Session, shared by every location so the route can read them. */
export interface CacheInterface {
  readonly get: (sessionID: SessionSchema.ID) => Effect.Effect<Suggestions>
  /** Stores and publishes suggestions. */
  readonly set: (sessionID: SessionSchema.ID, value: Suggestions, location?: Location.Ref) => Effect.Effect<void>
  /** Forgets a Session's suggestions, publishing an empty list if it had any. */
  readonly clear: (sessionID: SessionSchema.ID, location?: Location.Ref) => Effect.Effect<void>
}

export class Cache extends Context.Service<Cache, CacheInterface>()("@opencode/SessionSuggestCache") {}

export const cacheLayer = Layer.effect(
  Cache,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const entries = new Map<SessionSchema.ID, Suggestions>()
    const publish = (sessionID: SessionSchema.ID, value: Suggestions, location?: Location.Ref) =>
      bus
        .publish(
          SessionSuggestionsEvent.Suggestions,
          {
            sessionID,
            ...(value.messageID ? { messageID: value.messageID } : {}),
            suggestions: [...value.suggestions],
          },
          location ? { location } : undefined,
        )
        .pipe(Effect.asVoid)
    return Cache.of({
      get: (sessionID) => Effect.sync(() => entries.get(sessionID) ?? empty),
      set: (sessionID, value, location) =>
        Effect.suspend(() => {
          if (value.suggestions.length === 0 && !entries.has(sessionID)) return Effect.void
          if (value.suggestions.length === 0) entries.delete(sessionID)
          else entries.set(sessionID, value)
          return publish(sessionID, value, location)
        }),
      clear: (sessionID, location) =>
        Effect.suspend(() => (entries.delete(sessionID) ? publish(sessionID, empty, location) : Effect.void)),
    })
  }),
)

export const cacheNode = makeGlobalNode({ service: Cache, layer: cacheLayer, deps: [Bus.node] })

export interface Interface {
  /** Starts predicting replies to the Session's latest assistant message in the background, replacing any run. */
  readonly start: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  /** Stops any run and clears the Session's suggestions, as a new turn starts. */
  readonly clear: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  /** Predicts and stores suggestions now; `start` runs this in the background. */
  readonly generate: (sessionID: SessionSchema.ID) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionSuggest") {}

/** Suggestions are on unless a config sets `experimental.suggestions` to false. */
export const enabled = (entries: readonly ConfigEntry[]) =>
  Config.latest(entries, "experimental")?.suggestions !== false

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const llm = yield* AI.Service
    const config = yield* Config.Service
    const context = yield* SessionContext.Service
    const store = yield* SessionStore.Service
    const cache = yield* Cache
    const location = yield* Location.Service
    const ref: Location.Ref = {
      directory: location.directory,
      ...(location.workspaceID ? { workspaceID: location.workspaceID } : {}),
    }
    const runs = yield* FiberMap.make<SessionSchema.ID, void, never>()

    const attempt = Effect.fn("SessionSuggest.attempt")(function* (input: {
      readonly session: SessionSchema.Info
      readonly agent: Agent.Info
      readonly text: string
      readonly model: SessionRunnerModel.Resolved
    }) {
      const chunks: Array<{ id: string; text: string }> = []
      const commentary = new Set<string>()
      let failed = false
      let usage: SessionUsage.Recorded | undefined
      const recordUsage = Effect.suspend(() =>
        usage
          ? bus.publish(SessionEvent.UsageRecorded, { sessionID: input.session.id, source: "suggest", ...usage })
          : Effect.void,
      )
      // Suggestions are a standalone utility request, like titles, so they share its request shape and hooks.
      const prepared = yield* context.request.title({
        session: input.session,
        agent: input.agent.id,
        model: input.model,
        system: input.agent.system ? [SystemPart.make(input.agent.system)] : [],
        messages: [Message.user(input.text)],
      })
      if (prepared.event.result !== undefined) return
      const metadataKey = Api.record(prepared.request.model.api).metadataKey ?? prepared.request.model.provider
      yield* llm.stream(prepared.request, prepared.options).pipe(
        Stream.runForEach((event) => {
          if (event.type === "text-start" || event.type === "text-delta" || event.type === "text-end") {
            const phase = event.providerMetadata?.[metadataKey]?.phase
            if (phase === "commentary") commentary.add(event.id)
            if (phase === "final_answer" || phase === null) commentary.delete(event.id)
          }
          if (event.type === "text-delta") chunks.push({ id: event.id, text: event.text })
          if (event.type === "finish") {
            const step = SessionUsage.record(event.usage, input.model.cost)
            usage = usage ? SessionUsage.add(usage, step) : step
          }
          return Effect.void
        }),
        Effect.catchTag("AI.Error", (error) =>
          Effect.logWarning("Suggested replies request failed", { error: error.message }).pipe(
            Effect.andThen(
              Effect.sync(() => {
                failed = true
              }),
            ),
          ),
        ),
        Effect.onInterrupt(() => recordUsage.pipe(Effect.asVoid)),
      )
      yield* recordUsage
      if (failed) return
      return chunks
        .filter((chunk) => !commentary.has(chunk.id))
        .map((chunk) => chunk.text)
        .join("")
    })

    const generate = Effect.fn("SessionSuggest.generate")(function* (sessionID: SessionSchema.ID) {
      if (!enabled(yield* config.entries())) return
      const session = yield* store.get(sessionID)
      // Subagent sessions have no user typing into them.
      if (!session || session.parentID) return
      const messages = yield* store.context(sessionID)
      const last = messages.findLast((message) => message.type === "assistant" || message.type === "user")
      if (last?.type !== "assistant") return
      const conversation = transcript(messages)
      if (!conversation) return
      const selection = yield* context.selectTitle(session, Agent.ID.make("suggest"))
      if (!selection) return
      const text = prompt(conversation)
      const parsed = parse(
        (yield* attempt({ session, agent: selection.agent, text, model: selection.selected })) ??
          (selection.primary && !isDeepStrictEqual(selection.selected.ref, selection.primary.ref)
            ? ((yield* attempt({ session, agent: selection.agent, text, model: selection.primary })) ?? "")
            : ""),
      )
      yield* cache.set(sessionID, { messageID: last.id, suggestions: parsed }, ref)
    })

    const guarded = (sessionID: SessionSchema.ID) =>
      generate(sessionID).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logWarning("Suggested replies failed", { sessionID, cause: Cause.pretty(cause) }),
        ),
      )

    return Service.of({
      start: (sessionID) => FiberMap.run(runs, sessionID, guarded(sessionID)).pipe(Effect.asVoid),
      clear: (sessionID) => FiberMap.remove(runs, sessionID).pipe(Effect.andThen(cache.clear(sessionID, ref))),
      generate: guarded,
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Bus.node, aiClient, Config.node, SessionContext.node, SessionStore.node, Location.node, cacheNode],
})
