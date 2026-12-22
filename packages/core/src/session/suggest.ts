export * as SessionSuggest from "./suggest.js"

import { appendFile, mkdir } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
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
import { SessionTitle } from "./title.js"
import { SessionUsage } from "./usage.js"

export const MAX = SessionSuggestionsEvent.MAX
/** Suggestions longer than this are explanations or answers, not something the user would type. */
const MAX_SUGGESTION_LENGTH = 100
/** How many earlier user and assistant turns the model sees before the latest assistant message. */
const EARLIER_ENTRIES = 5
const MAX_USER_LENGTH = 1_000
const MAX_EARLIER_ASSISTANT_LENGTH = 1_500
const MAX_EARLIER_LENGTH = 4_000
const MAX_LATEST_TEXT_LENGTH = 2_500
const MAX_LATEST_LENGTH = 2_800
const MAX_ORIGINAL_REQUEST_LENGTH = 300
const MAX_CONTEXT_LENGTH = 7_500
/** Tool summaries kept for the latest turn and for each earlier assistant turn. */
const LATEST_TOOLS = 6
const EARLIER_TOOLS = 4
/** Characters of the user's reply recorded in the suggestions ledger. */
const MAX_LEDGER_USER_TEXT = 240
/** Similarity at or above which a reply counts as an edited suggestion. */
export const EDITED_THRESHOLD = 0.55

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

/** Automated user messages (timers, hooks, relayed results) rather than something the user typed. */
const AUTOMATED_PREFIXES = ["From session ", "[Wake", "Timer ", "<background-result", "Automation "]

/** Root session IDs reserved for automated/factory/cron flows with no human typing into them. */
export const AUTOMATED_SESSION_PREFIXES = [
  "ses_factory_",
  "ses_alert_",
  "ses_cut_",
  "ses_digest_",
  "ses_dell_nudge",
  "ses_shepherd_",
] as const

/** Sessions that should never generate reply suggestions: missing, subagents, archived, `bk-*`, or automated IDs. */
export function shouldSkip(
  session:
    | (Pick<SessionSchema.Info, "id" | "parentID" | "title"> & { readonly time?: { readonly archived?: unknown } })
    | undefined,
): boolean {
  if (!session || session.parentID) return true
  if (session.time?.archived !== undefined && session.time?.archived !== null) return true
  if (session.title?.startsWith("bk-")) return true
  return AUTOMATED_SESSION_PREFIXES.some((prefix) => session.id.startsWith(prefix))
}

export function isAutomatedUser(message: SessionMessage.User): boolean {
  const metadata = message.metadata
  if (metadata?.automation || metadata?.synthetic || metadata?.["anomaly.session"]) return true
  const text = message.text.trim()
  return AUTOMATED_PREFIXES.some((prefix) => text.startsWith(prefix)) || /^Tell Ben\b.*rest timer/i.test(text)
}

const oneLine = (value: string) => value.replace(/\s+/g, " ").trim()
const basename = (value: string) => value.split(/[\\/]/).filter(Boolean).at(-1) ?? value
const stringInput = (part: SessionMessage.AssistantTool, ...keys: string[]) => {
  const input: unknown = part.state.input
  if (!input || typeof input !== "object") return undefined
  for (const key of keys) {
    const value = (input as Record<string, unknown>)[key]
    if (typeof value === "string" && value.trim()) return value
  }
  return undefined
}

/** One short line saying what a tool call did, so the model knows what already happened this turn. */
export function summarizeTool(part: SessionMessage.AssistantTool): string {
  const name = part.name
  const summary = (() => {
    if (name === "bash" || name === "shell") {
      const command = stringInput(part, "command", "cmd")
      return command ? `[ran \`${TextBoundary.head(oneLine(command), 90)}\`]` : `[ran ${name}]`
    }
    if (name === "execute") {
      const command = /command:\s*["'`]([^"'`]+)["'`]/.exec(stringInput(part, "code") ?? "")?.[1]
      return command ? `[ran \`${TextBoundary.head(oneLine(command), 90)}\`]` : "[ran execute script]"
    }
    if (name === "edit" || name === "write" || name === "read") {
      const file = stringInput(part, "path", "filePath", "file_path", "file")
      return file ? `[${name} ${basename(file)}]` : `[${name}]`
    }
    if (name === "subagent" || name === "task") {
      const description = stringInput(part, "description", "prompt")
      return description ? `[subagent: ${TextBoundary.head(oneLine(description), 60)}]` : "[subagent]"
    }
    if (name === "question") return "[asked question]"
    return `[tool ${name}]`
  })()
  return part.state.status === "error" ? `${summary} (ERROR)` : summary
}

const assistantText = (message: SessionMessage.Assistant) =>
  message.content
    .flatMap((part) => (part.type === "text" ? [part.text.trim()] : []))
    .filter(Boolean)
    .join("\n")
const assistantTools = (messages: readonly SessionMessage.Assistant[]) =>
  messages.flatMap((message) => message.content.flatMap((part) => (part.type === "tool" ? [summarizeTool(part)] : [])))

const renderUser = (message: SessionMessage.User) => {
  const text = message.text.trim()
  if (!text) return undefined
  const label = isAutomatedUser(message) ? "System/Automated" : "User"
  return `${label}: ${TextBoundary.head(text, MAX_USER_LENGTH)}`
}

const renderAssistantTurn = (turn: readonly SessionMessage.Assistant[]) => {
  const tools = assistantTools(turn).slice(-EARLIER_TOOLS)
  const text = turn.map(assistantText).filter(Boolean).join("\n")
  if (!text && tools.length === 0) return undefined
  const lines = [
    ...(tools.length ? [`Tools: ${tools.join(" ")}`] : []),
    // The end of a reply carries the question or next step the user answers.
    ...(text ? [TextBoundary.tail(text, MAX_EARLIER_ASSISTANT_LENGTH)] : []),
  ]
  return `Assistant: ${lines.join("\n")}`
}

/** Renders user messages and runs of consecutive assistant messages (one per step) as transcript entries. */
const renderEntries = (messages: readonly SessionMessage.Info[]) => {
  const entries: string[] = []
  let turn: SessionMessage.Assistant[] = []
  const flush = () => {
    const rendered = turn.length ? renderAssistantTurn(turn) : undefined
    if (rendered) entries.push(rendered)
    turn = []
  }
  for (const message of messages) {
    if (message.type === "assistant") {
      turn.push(message)
      continue
    }
    if (message.type !== "user") continue
    flush()
    const rendered = renderUser(message)
    if (rendered) entries.push(rendered)
  }
  flush()
  return entries
}

/**
 * Renders the context the model predicts from: optional `<session>` facts, `<earlier_messages>`, and the
 * `<latest_assistant_message>` with a summary of the tools its turn ran, within a character budget.
 */
export function transcript(messages: readonly SessionMessage.Info[], options?: { readonly title?: string }) {
  // The latest turn is everything after the last user message; it never reaches back across that message.
  const turnStart = messages.findLastIndex((message) => message.type === "user") + 1
  const turn = messages
    .slice(turnStart)
    .filter((message): message is SessionMessage.Assistant => message.type === "assistant")
  const latest = turn.findLast((message) => assistantText(message).length > 0)
  const latestTools = assistantTools(turn).slice(-LATEST_TOOLS)
  const blocks: string[] = []

  const conversational = messages.filter((message) => message.type === "user" || message.type === "assistant")
  const session: string[] = []
  const title = options?.title?.trim()
  if (title) session.push(`Session title: ${title}`)
  if (conversational.length > 6) {
    const first = messages.find(
      (message): message is SessionMessage.User =>
        message.type === "user" && message.text.trim().length > 0 && !isAutomatedUser(message),
    )
    if (first)
      session.push(`Original request: ${TextBoundary.head(oneLine(first.text.trim()), MAX_ORIGINAL_REQUEST_LENGTH)}`)
  }
  if (session.length) blocks.push(`<session>\n${session.join("\n")}\n</session>`)

  const earlier = TextBoundary.tail(
    renderEntries(messages.slice(0, turnStart)).slice(-EARLIER_ENTRIES).join("\n\n"),
    MAX_EARLIER_LENGTH,
  )
  if (earlier) blocks.push(`<earlier_messages>\n${earlier}\n</earlier_messages>`)

  const hasLatest = latest !== undefined || latestTools.length > 0
  if (hasLatest) {
    const body = TextBoundary.tail(
      [
        ...(latestTools.length ? [`Tools run this turn: ${latestTools.join(" ")}`] : []),
        ...(latest ? [TextBoundary.tail(assistantText(latest), MAX_LATEST_TEXT_LENGTH)] : []),
      ].join("\n"),
      MAX_LATEST_LENGTH,
    )
    blocks.push(`<latest_assistant_message>\n${body}\n</latest_assistant_message>`)
  }

  if (!earlier && !hasLatest) return ""
  return TextBoundary.tail(blocks.join("\n\n"), MAX_CONTEXT_LENGTH)
}

export const prompt = (conversation: string) =>
  conversation.startsWith("<")
    ? `Here is the recent conversation:\n\n${conversation}\n\nReply with only the user's most likely next messages, one per line.`
    : `Here is the recent conversation:\n\n<conversation>\n${conversation}\n</conversation>\n\nReply with only the user's most likely next messages, one per line.`

const normalize = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()

const levenshtein = (a: string, b: string) => {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const current = [i]
    for (let j = 1; j <= b.length; j++)
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1))
    previous = current
  }
  return previous[b.length]!
}

/** Similarity in [0, 1] of two normalized strings: the best of token Jaccard and character edit similarity. */
export function similarity(a: string, b: string) {
  if (!a && !b) return 1
  if (!a || !b) return 0
  const left = new Set(a.split(" "))
  const right = new Set(b.split(" "))
  let shared = 0
  for (const token of left) if (right.has(token)) shared++
  const jaccard = shared / (left.size + right.size - shared)
  // Edit distance is quadratic; replies far longer than any suggestion are not edits of one anyway.
  const edit = a.length > 400 || b.length > 400 ? 0 : 1 - levenshtein(a, b) / Math.max(a.length, b.length)
  return Math.max(jaccard, edit)
}

export interface ReplyMatch {
  /** The suggestion the reply equals, ignoring case and punctuation. */
  readonly matchedIndex: number | null
  /** The suggestion most similar to the reply. */
  readonly bestIndex: number | null
  readonly bestSimilarity: number | null
  readonly outcome: "exact" | "edited" | "ignored"
}

/** Classifies the user's reply against the suggestions offered before it: sent as is, edited, or ignored. */
export function classifyReply(suggestions: readonly string[], userText: string): ReplyMatch {
  const reply = normalize(userText)
  const normalized = suggestions.map(normalize)
  const exact = normalized.findIndex((suggestion) => suggestion === reply)
  let bestIndex: number | null = null
  let bestSimilarity: number | null = null
  normalized.forEach((suggestion, index) => {
    const score = similarity(suggestion, reply)
    if (bestSimilarity === null || score > bestSimilarity) {
      bestIndex = index
      bestSimilarity = score
    }
  })
  const rounded = bestSimilarity === null ? null : Math.round(bestSimilarity * 1000) / 1000
  const matchedIndex = exact === -1 ? null : exact
  return {
    matchedIndex,
    bestIndex,
    bestSimilarity: rounded,
    outcome: matchedIndex !== null ? "exact" : rounded !== null && rounded >= EDITED_THRESHOLD ? "edited" : "ignored",
  }
}
export const matchOutcome = classifyReply

/** The first user message after the suggestions' assistant message, or the latest one when that message is gone. */
export function replyAfter(messages: readonly SessionMessage.Info[], messageID: SessionMessage.ID | undefined) {
  const index = messageID === undefined ? -1 : messages.findIndex((message) => message.id === messageID)
  if (index !== -1)
    return messages.slice(index + 1).find((message): message is SessionMessage.User => message.type === "user")
  const last = messages.findLast((message) => message.type === "user" || message.type === "assistant")
  return last?.type === "user" ? last : undefined
}

const isTestRun = () => {
  const bun = (globalThis as { Bun?: { main?: string } }).Bun
  return (
    process.env.NODE_ENV === "test" ||
    process.env.BUN_ENV === "test" ||
    Boolean(bun?.main && /\.test\.[tj]sx?$/.test(bun.main)) ||
    process.argv.some((arg) => arg === "test" || /\.test\.[tj]sx?$/.test(arg))
  )
}

/**
 * The suggestions ledger file: OPENCODE_SUGGESTIONS_LEDGER names it ("off" or "0" disables it), and unset it is the
 * shared CCCB ledger, except under tests, which never write the live ledger.
 */
export const ledgerFile = (): { readonly file: string; readonly configured: boolean } | undefined => {
  const configured = process.env.OPENCODE_SUGGESTIONS_LEDGER?.trim()
  if (configured === "off" || configured === "0") return undefined
  if (configured) return { file: configured, configured: true }
  if (isTestRun()) return undefined
  return {
    file: path.join(os.homedir(), ".local", "state", "cccb", "ledgers", "suggestions.jsonl"),
    configured: false,
  }
}

// The default directory is not created: where it is missing the append fails and is only logged.
const appendSuggestionsLedger = (row: Record<string, unknown>) =>
  Effect.suspend(() => {
    const target = ledgerFile()
    if (!target) return Effect.void
    return Effect.tryPromise(async () => {
      if (target.configured) await mkdir(path.dirname(target.file), { recursive: true })
      await appendFile(target.file, `${JSON.stringify(row)}\n`, "utf8")
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("failed to append the suggestions ledger", { cause: Cause.pretty(cause) }),
      ),
    )
  })

const modelName = (ref: SessionRunnerModel.Resolved["ref"]) =>
  `${ref.providerID}/${ref.id}${ref.variant ? `#${ref.variant}` : ""}`

/** What the suggestions ledger needs about an offer to resolve it later; never published. */
export interface OfferMeta {
  readonly model: string
  readonly offeredAt: number
}

export interface CachedEntry extends Suggestions, Partial<OfferMeta> {}

/** Latest suggestions per Session, shared by every location so the route can read them. */
export interface CacheInterface {
  readonly get: (sessionID: SessionSchema.ID) => Effect.Effect<Suggestions>
  /** Stores and publishes suggestions; `meta` is kept for telemetry only. */
  readonly set: (
    sessionID: SessionSchema.ID,
    value: Suggestions,
    location?: Location.Ref,
    meta?: OfferMeta,
  ) => Effect.Effect<void>
  /** Forgets a Session's suggestions, publishing an empty list if it had any. */
  readonly clear: (sessionID: SessionSchema.ID, location?: Location.Ref) => Effect.Effect<void>
  /** The cached suggestions with their offer metadata, for telemetry. */
  readonly peek?: (sessionID: SessionSchema.ID) => Effect.Effect<CachedEntry | undefined>
  /** Like `clear`, but returns what it removed; the read and the removal happen in one synchronous step. */
  readonly take?: (sessionID: SessionSchema.ID, location?: Location.Ref) => Effect.Effect<CachedEntry | undefined>
}

export class Cache extends Context.Service<Cache, CacheInterface>()("@opencode/SessionSuggestCache") {}

export const cacheLayer = Layer.effect(
  Cache,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const entries = new Map<SessionSchema.ID, Suggestions>()
    const metas = new Map<SessionSchema.ID, OfferMeta>()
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
    const take = (sessionID: SessionSchema.ID, location?: Location.Ref) =>
      Effect.suspend(() => {
        const value = entries.get(sessionID)
        const meta = metas.get(sessionID)
        entries.delete(sessionID)
        metas.delete(sessionID)
        if (!value) return Effect.succeed(undefined)
        const taken: CachedEntry = { ...value, ...meta }
        return publish(sessionID, empty, location).pipe(Effect.as(taken))
      })
    return Cache.of({
      get: (sessionID) => Effect.sync(() => entries.get(sessionID) ?? empty),
      set: (sessionID, value, location, meta) =>
        Effect.suspend(() => {
          if (value.suggestions.length === 0 && !entries.has(sessionID)) return Effect.void
          if (value.suggestions.length === 0) {
            entries.delete(sessionID)
            metas.delete(sessionID)
          } else {
            entries.set(sessionID, value)
            if (meta) metas.set(sessionID, meta)
            else metas.delete(sessionID)
          }
          return publish(sessionID, value, location)
        }),
      clear: (sessionID, location) => take(sessionID, location).pipe(Effect.asVoid),
      take,
      peek: (sessionID) =>
        Effect.sync(() => {
          const value = entries.get(sessionID)
          return value ? { ...value, ...metas.get(sessionID) } : undefined
        }),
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
      // Skip missing, subagents, archived sessions, bk-* eval/judge runs, and automated/factory/cron sessions.
      if (!session || shouldSkip(session)) return
      const messages = yield* store.context(sessionID)
      const last = messages.findLast((message) => message.type === "assistant" || message.type === "user")
      if (last?.type !== "assistant") return
      const conversation = transcript(messages, {
        ...(session.title && !SessionTitle.isUntitled(session) ? { title: session.title } : {}),
      })
      if (!conversation) return
      const selection = yield* context.selectTitle(session, Agent.ID.make("suggest"))
      if (!selection) return
      const text = prompt(conversation)
      const startedAt = Date.now()
      let usedModel = selection.selected
      let fallbackUsed = Boolean(selection.fallbackUsed)
      let reply = yield* attempt({ session, agent: selection.agent, text, model: selection.selected })
      const fallbacks =
        selection.fallbacks ??
        (selection.primary &&
        !isDeepStrictEqual(selection.selected.ref, selection.primary.ref) &&
        SessionContext.isSafeFallback(selection.selected.ref, selection.primary.ref)
          ? [selection.primary]
          : [])
      for (const fallback of fallbacks) {
        if (reply !== undefined) break
        usedModel = fallback
        fallbackUsed = true
        reply = yield* attempt({ session, agent: selection.agent, text, model: fallback })
      }
      const parsed = parse(reply ?? "")
      const offeredAt = Date.now()
      const model = modelName(usedModel.ref)
      // A failed or hook-answered request offered nothing; only a real model reply, even an empty one, is an offer.
      if (reply !== undefined)
        yield* appendSuggestionsLedger({
          ts: new Date(offeredAt).toISOString(),
          event: "offered",
          session_id: sessionID,
          message_id: last.id,
          model,
          fallback_used: fallbackUsed,
          suggestions: parsed,
          count: parsed.length,
          context_chars: conversation.length,
          latency_ms: Math.max(0, offeredAt - startedAt),
        })
      yield* cache.set(sessionID, { messageID: last.id, suggestions: parsed }, ref, { model, offeredAt })
    })

    // Records how the user answered suggestions a new turn already cleared. Never fails.
    const resolveEntry = (sessionID: SessionSchema.ID, entry: CachedEntry) =>
      Effect.gen(function* () {
        const messages = yield* store.context(sessionID)
        const reply = replyAfter(messages, entry.messageID)
        const base = {
          ts: new Date().toISOString(),
          event: "resolved" as const,
          session_id: sessionID,
          message_id: entry.messageID ?? null,
          model: entry.model ?? null,
          suggestions: entry.suggestions,
        }
        if (!reply) {
          yield* appendSuggestionsLedger({
            ...base,
            outcome: "cleared",
            user_text: null,
            matched_index: null,
            best_index: null,
            best_similarity: null,
          })
          return
        }
        const timing = {
          user_message_id: reply.id,
          time_to_reply_ms: entry.offeredAt === undefined ? null : Math.max(0, Date.now() - entry.offeredAt),
        }
        const userText = TextBoundary.head(reply.text.trim(), MAX_LEDGER_USER_TEXT)
        if (isAutomatedUser(reply)) {
          yield* appendSuggestionsLedger({
            ...base,
            ...timing,
            outcome: "automated",
            user_text: userText,
            matched_index: null,
            best_index: null,
            best_similarity: null,
          })
          return
        }
        const match = classifyReply(entry.suggestions, reply.text)
        yield* appendSuggestionsLedger({
          ...base,
          ...timing,
          outcome: match.outcome,
          user_text: userText,
          matched_index: match.matchedIndex,
          best_index: match.bestIndex,
          best_similarity: match.bestSimilarity,
        })
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Suggested replies telemetry failed", { sessionID, cause: Cause.pretty(cause) }),
        ),
      )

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
      clear: (sessionID) =>
        Effect.gen(function* () {
          yield* FiberMap.remove(runs, sessionID)
          // Take and clear the entry before any I/O, so an interrupted or concurrent clear never leaves stale
          // suggestions on screen or resolves the same offer twice.
          const entry = cache.take
            ? yield* Effect.uninterruptible(cache.take(sessionID, ref))
            : yield* cache.clear(sessionID, ref).pipe(Effect.as(undefined))
          if (entry && entry.suggestions.length > 0) yield* resolveEntry(sessionID, entry)
        }),
      generate: guarded,
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Bus.node, aiClient, Config.node, SessionContext.node, SessionStore.node, Location.node, cacheNode],
})
