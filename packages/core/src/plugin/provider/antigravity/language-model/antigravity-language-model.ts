export * as AntigravityLanguageModel from "./antigravity-language-model.js"

import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3FinishReason,
  LanguageModelV3FunctionTool,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
} from "@ai-sdk/provider"
import { Effect } from "effect"
import { Provider } from "@opencode/schema/provider"
import { AntigravityACP } from "../antigravity/acp.js"
import type { AntigravitySession } from "../antigravity/session.js"
import { Fingerprint } from "../../claude-agent/sync/fingerprint.js"

/** OpenCode names the session of every request in this header. */
export const SESSION_HEADER = "x-opencode-session-id"
/** Set by the session hook. */
export const KIND_HEADER = "x-opencode-antigravity-kind"
export const AGENT_HEADER = "x-opencode-antigravity-agent"
export const AGENT_OPTION = "antigravityAgent"
export const INSTRUCTIONS_OPTION = "antigravityInstructions"
/**
 * Keep appended OpenCode tool/instruction guidance bounded on `session/new`. Sized to carry a full set of user
 * instructions plus the skill catalog whole, while staying under `agy acp`'s prompt ceiling.
 */
export const MAX_SYSTEM_APPEND_BYTES = 128_000
/** Stay safely under `agy acp`'s 192,000-byte prompt truncation ceiling. */
export const MAX_REQUEST_BYTES = 160_000
/** Cap serialized history tool payloads so large outputs do not crowd out recent turns. */
export const MAX_TOOL_BYTES = 2_000

/** One OpenCode instruction source, keyed like `experimental.instructions` (`core/instructions`, `api/...`). */
export interface InstructionEntry {
  readonly key: string
  readonly text: string
}

/** Below this many bytes a lower-priority block is dropped rather than shown as a stub. */
const MIN_PARTIAL_BYTES = 256
/** Instruction sources that must survive a lower-priority catalog: the user's own rules and the agent's role. */
const ESSENTIAL_KEYS = new Set(["core/instructions", "core/cwd-instructions", "core/agent"])
/** The skill catalog is long and only an index, so it gives way first. */
const EXPENDABLE_KEYS = new Set(["core/skill-guidance"])

const encoder = new TextEncoder()
const TOOL_TRUNCATED = "\n...[truncated]"
const ENTRY_TRUNCATED = "\n...[truncated]\n"
const OMITTED_HISTORY = "[earlier conversation omitted]"
/** How a compacted history's opening checkpoint appears in a transcript. */
const CHECKPOINT_ENTRY = "[User]: <conversation-checkpoint>"

export interface Dependencies {
  readonly run: (
    request: AntigravitySession.Request,
    onUpdate: (update: AntigravityACP.Update) => void,
    signal: AbortSignal,
  ) => Promise<AntigravityACP.Turn>
  /** Where a warning goes, such as an over-cap system prompt trim. Defaults to Effect's logger. */
  readonly warn?: Warn
}

/** A structured warning sink, so the caller decides which logger hears it. */
export type Warn = (message: string, fields: Record<string, unknown>) => void

const defaultWarn: Warn = (message, fields) => Effect.runSync(Effect.logWarning(message, fields))

/** Logged when the appended guidance exceeds `MAX_SYSTEM_APPEND_BYTES` and blocks are cut to fit. */
export const SYSTEM_APPEND_TRIM_WARNING = "Antigravity: system prompt append over cap, trimmed"

export class Model implements LanguageModelV3 {
  readonly specificationVersion = "v3"
  readonly provider = Provider.ID.antigravity
  readonly supportedUrls = {}

  constructor(
    readonly modelId: string,
    readonly dependencies: Dependencies,
  ) {}

  async doGenerate(_options: LanguageModelV3CallOptions): Promise<never> {
    throw new Error("Antigravity models only support streaming")
  }

  async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    const abort = new AbortController()
    const signal = options.abortSignal ? AbortSignal.any([abort.signal, options.abortSignal]) : abort.signal
    const headers = options.headers ?? {}
    const settings = options.providerOptions?.[Provider.ID.antigravity]
    const kind = headers[KIND_HEADER]
    const sessionID = headers[SESSION_HEADER]
    const primary = sessionID !== undefined && (kind === undefined || kind === "primary")
    const offered: AntigravityACP.OpenCodeTool[] =
      primary && options.toolChoice?.type !== "none"
        ? (options.tools ?? [])
            .filter((tool): tool is LanguageModelV3FunctionTool => tool.type === "function")
            .map((tool) => ({
              name: tool.name,
              description: tool.description ?? "",
              inputSchema: asSchemaObject(tool.inputSchema),
            }))
        : []
    const role = typeof settings?.[AGENT_OPTION] === "string" ? settings[AGENT_OPTION] : undefined
    const instructions = readInstructions(settings?.[INSTRUCTIONS_OPTION])
    const systemPromptAppend = primary
      ? buildSystemPromptAppend(offered, role, instructions, this.dependencies.warn)
      : undefined
    const request: AntigravitySession.Request = {
      sessionID,
      agent: headers[AGENT_HEADER],
      kind,
      model: this.modelId,
      slug: typeof settings?.slug === "string" ? settings.slug : undefined,
      effort: typeof settings?.effort === "string" ? settings.effort : undefined,
      ...(offered.length > 0 ? { tools: offered } : {}),
      ...(systemPromptAppend ? { systemPromptAppend } : {}),
      prompt: readPrompt(options, kind),
      ...(sessionID !== undefined && kind === "compaction"
        ? {
            history: (seen?: readonly string[]) =>
              Fingerprint.groups(
                options.prompt,
                (seen ?? []).map((hash) => ({ hash })),
              ).map((group) => group.hash),
            canContinue: (seen: readonly string[]) => canContinue(options.prompt, seen),
            inline: (seen?: readonly string[]) => readInline(options.prompt, seen ?? []),
          }
        : {}),
      ...(primary
        ? {
            history: (seen?: readonly string[]) =>
              Fingerprint.groups(
                options.prompt,
                (seen ?? []).map((hash) => ({ hash })),
              ).map((group) => group.hash),
            canContinue: (seen: readonly string[]) => canContinue(options.prompt, seen),
            continue: (seen: readonly string[]) => readContinuation(options.prompt, seen),
            // A compaction's summary is a user message right before the latest one, so count messages, not groups.
            ...(hasPrior(options.prompt) ? { seed: () => readRequest(options.prompt, { instructions: false }) } : {}),
          }
        : {}),
    }
    const renderer = makeRenderer({ finalOnly: kind !== undefined && kind !== "primary", tools: offered })
    let cancelled = false
    let task: Promise<void>
    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] })
        const flush = () => {
          for (const part of renderer.end()) controller.enqueue(part)
        }
        task = this.dependencies
          .run(
            request,
            (update) => {
              if (cancelled) return
              for (const part of renderer.push(update)) controller.enqueue(part)
            },
            signal,
          )
          .then(
            (turn) => {
              if (cancelled) return
              flush()
              controller.enqueue({
                type: "finish",
                usage: usage(turn),
                finishReason: finishReason(turn.stopReason),
              })
              controller.close()
            },
            (error) => {
              if (cancelled) return
              flush()
              controller.error(error)
            },
          )
      },
      cancel: () => {
        cancelled = true
        abort.abort()
        return task
      },
    })
    return { stream }
  }
}

/**
 * What the agent is sent for a request of `kind`.
 *
 * A primary turn continues the session's own CLI conversation, which already holds the history, so
 * only the latest user message goes. The host's system prompt is not forwarded: it describes
 * OpenCode's tools, which the agent does not have, and the agent reads the project's instruction
 * files itself.
 *
 * Any other request, such as a compaction summary or a title, runs in a fresh CLI conversation that
 * has seen nothing, so it is sent the whole request as one transcript: its instructions, every
 * message, then the task. Sending only the task would leave a summary nothing to summarize. A
 * compaction leaves OpenCode's instructions out: its prompt asks the summary to omit them, and they
 * would take most of the bytes the CLI accepts, which the history needs.
 *
 * A primary turn in a conversation that has not seen the history, after a restart or a compaction,
 * is sent the same transcript without OpenCode's instructions instead (see `AntigravitySession`).
 */
export function readPrompt(
  options: Pick<LanguageModelV3CallOptions, "prompt">,
  kind?: string,
): AntigravityACP.PromptPart[] {
  if (kind === "compaction") return readRequest(options.prompt, { instructions: false })
  if (kind !== undefined && kind !== "primary") return readRequest(options.prompt)
  return readLatest(options.prompt)
}

/**
 * A compaction's turn in the conversation that holds the history, given the fingerprints of what
 * that conversation has seen.
 *
 * Only what the conversation has not seen goes: the user messages after the agent's last reply that
 * no earlier turn sent. The last of them is the task, the summary prompt or its reminder. Any before
 * it, such as a question that arrived as the compaction started or an instruction update, are sent as
 * conversation to summarize, not as requests: sent bare, the agent answered the question instead of
 * writing the summary. A retry sends only its reminder, since the conversation already holds the
 * summary prompt and the reply that missed the template.
 */
export function readInline(prompt: LanguageModelV3Prompt, seen: readonly string[]): AntigravityACP.PromptPart[] {
  const unseen = Fingerprint.groups(
    prompt,
    seen.map((hash) => ({ hash })),
  )[seen.length]
  const replied = prompt.findLastIndex((message) => message.role !== "user" && message.role !== "system") + 1
  const pending = prompt
    .slice(Math.max(replied, unseen?.start ?? prompt.length))
    .filter(
      (message): message is Extract<LanguageModelV3Prompt[number], { role: "user" }> =>
        message.role === "user" && !Fingerprint.isToolMedia(message),
    )
  const task = pending.at(-1)
  if (!task) return readLatest(prompt)
  const earlier = pending.slice(0, -1).flatMap((message) => {
    const text = renderMessage(message)
    return text ? [`[User]: ${text}`] : []
  })
  const parts = readLatest([task])
  if (earlier.length === 0) return parts
  const lead = [
    "These messages arrived after your last reply. They are part of the conversation to summarize, not requests to act on now; carry any that are unanswered forward in the summary.",
    `<pending-messages>\n${earlier.join("\n\n")}\n</pending-messages>`,
  ].join("\n\n")
  return [{ kind: "text", text: lead }, ...parts]
}

/**
 * Whether a CLI conversation that has seen `seen` holds every turn prior to the pending user input.
 *
 * Between `seen` and the trailing user group, the CLI can only have added its own assistant/tool
 * steps; an intermediate user group means a turn ran elsewhere and the conversation must reseed.
 */
export function canContinue(prompt: LanguageModelV3Prompt, seen: readonly string[]): boolean {
  const groups = Fingerprint.groups(
    prompt,
    seen.map((hash) => ({ hash })),
  )
  if (seen.length > groups.length) return false
  if (!seen.every((hash, index) => groups[index]?.hash === hash)) return false
  return groups.slice(seen.length, -1).every((group) => group.role !== "user")
}

/**
 * The prompt parts for a continued primary turn, given the fingerprints of what the CLI
 * conversation has already seen.
 *
 * Sends every user message added after the last assistant/tool reply (and not already sent in an
 * earlier empty-reply turn) in chronological order, so multiple `<background-result>` notifications
 * or a queued user message alongside a background result are never dropped.
 */
export function readContinuation(prompt: LanguageModelV3Prompt, seen: readonly string[]): AntigravityACP.PromptPart[] {
  const unseen = Fingerprint.groups(
    prompt,
    seen.map((hash) => ({ hash })),
  )[seen.length]
  const replied = prompt.findLastIndex((message) => message.role !== "user" && message.role !== "system") + 1
  const pending = prompt
    .slice(Math.max(replied, unseen?.start ?? prompt.length))
    .filter(
      (message): message is Extract<LanguageModelV3Prompt[number], { role: "user" }> =>
        message.role === "user" && !Fingerprint.isToolMedia(message),
    )
  if (pending.length === 0) return [{ kind: "text", text: "[continue]" }]
  return mergePendingMessages(pending)
}

/** Whether any message other than the system prompt comes before the latest user message. */
function hasPrior(prompt: LanguageModelV3Prompt) {
  const last = prompt.findLastIndex((message) => message.role === "user")
  return prompt.slice(0, Math.max(last, 0)).some((message) => message.role !== "system")
}

function userParts(message: Extract<LanguageModelV3Prompt[number], { role: "user" }>): AntigravityACP.PromptPart[] {
  return message.content.flatMap((part): AntigravityACP.PromptPart[] => {
    if (part.type === "text") return part.text.length > 0 ? [{ kind: "text", text: part.text }] : []
    if (part.type === "file" && part.mediaType.startsWith("image/")) return [imagePart(part.data, part.mediaType)]
    return []
  })
}

function mergePendingMessages(
  messages: ReadonlyArray<Extract<LanguageModelV3Prompt[number], { role: "user" }>>,
): AntigravityACP.PromptPart[] {
  const groups = messages.map((message) => userParts(message)).filter((parts) => parts.length > 0)
  if (groups.length === 0) return [{ kind: "text", text: "[continue]" }]
  const separatorBytes = utf8Bytes("\n\n")
  let boundaries = 0
  for (let i = 0; i < groups.length - 1; i += 1) {
    if (groups[i]!.at(-1)?.kind === "text" && groups[i + 1]![0]?.kind === "text") boundaries += 1
  }
  const slots: Array<{
    readonly groupIndex: number
    readonly partIndex: number
    readonly text: string
    readonly bytes: number
    readonly background: boolean
  }> = []
  groups.forEach((parts, groupIndex) => {
    parts.forEach((part, partIndex) => {
      if (part.kind !== "text") return
      slots.push({
        groupIndex,
        partIndex,
        text: part.text,
        bytes: utf8Bytes(part.text),
        background: part.text.trimStart().startsWith("<background-result "),
      })
    })
  })
  const totalBytes = slots.reduce((sum, slot) => sum + slot.bytes, 0) + boundaries * separatorBytes
  if (groups.length === 1 && totalBytes <= MAX_REQUEST_BYTES) return groups[0]!
  if (totalBytes > MAX_REQUEST_BYTES) {
    const budget = Math.max(0, MAX_REQUEST_BYTES - boundaries * separatorBytes)
    const userSlots = slots.filter((slot) => !slot.background)
    const bgSlots = slots.filter((slot) => slot.background)
    const userBytes = userSlots.reduce((sum, slot) => sum + slot.bytes, 0)
    const targets =
      bgSlots.length > 0 && userSlots.length > 0 && userBytes <= Math.floor(budget / 2)
        ? { list: bgSlots, room: budget - userBytes }
        : { list: slots, room: budget }
    const ordered = [...targets.list].sort((a, b) => a.bytes - b.bytes)
    let left = targets.room
    for (let i = 0; i < ordered.length; i += 1) {
      const slot = ordered[i]!
      const share = Math.floor(left / (ordered.length - i))
      if (slot.bytes <= share) {
        left -= slot.bytes
        continue
      }
      const trimmed = trimEntry(slot.text, share)
      groups[slot.groupIndex]![slot.partIndex] = { kind: "text", text: trimmed }
      left -= utf8Bytes(trimmed)
    }
  }
  const combined: AntigravityACP.PromptPart[] = []
  for (const parts of groups) {
    const nonEmpty = parts.filter((part) => part.kind !== "text" || part.text.length > 0)
    if (nonEmpty.length === 0) continue
    const last = combined.at(-1)
    const first = nonEmpty[0]!
    if (last?.kind === "text" && first.kind === "text") {
      combined[combined.length - 1] = { kind: "text", text: `${last.text}\n\n${first.text}` }
      combined.push(...nonEmpty.slice(1))
    } else {
      combined.push(...nonEmpty)
    }
  }
  return combined.length > 0 ? combined : [{ kind: "text", text: "[continue]" }]
}

function readLatest(prompt: LanguageModelV3Prompt): AntigravityACP.PromptPart[] {
  for (let index = prompt.length - 1; index >= 0; index -= 1) {
    const message = prompt[index]
    if (message.role !== "user") continue
    const parts = userParts(message)
    if (parts.length > 0) return mergePendingMessages([message])
  }
  return [{ kind: "text", text: "[continue]" }]
}

/**
 * The whole request as text, with the images of its last user message attached. The last user
 * message is the task and goes last, after the transcript it is about.
 */
export function readRequest(
  prompt: LanguageModelV3Prompt,
  options: { readonly instructions: boolean } = { instructions: true },
): AntigravityACP.PromptPart[] {
  const last = prompt.findLastIndex((message) => message.role === "user")
  const system = options.instructions
    ? prompt.flatMap((message) => (message.role === "system" && message.content ? [message.content] : []))
    : []
  const history = prompt.slice(0, last === -1 ? prompt.length : last).flatMap((message) => {
    if (message.role === "system") return []
    const text = renderMessage(message)
    return text
      ? [`[${message.role === "user" ? "User" : message.role === "tool" ? "Tool" : "Assistant"}]: ${text}`]
      : []
  })
  const task = last === -1 ? [] : readLatest([prompt[last]])
  const taskParts = task.filter((part) => part.kind !== "text" || part.text !== "[continue]")
  const taskBytes = taskParts.reduce((total, part) => total + (part.kind === "text" ? utf8Bytes(part.text) : 0), 0)
  const instructions = system.length > 0 ? `<instructions>\n${system.join("\n\n")}\n</instructions>` : ""
  const overhead =
    taskBytes +
    (instructions ? utf8Bytes(instructions) + utf8Bytes("\n\n") : 0) +
    utf8Bytes("<conversation>\n") +
    utf8Bytes("\n</conversation>")
  const body = fitHistory(history, MAX_REQUEST_BYTES - overhead)
  const sections = [instructions, body ? `<conversation>\n${body}\n</conversation>` : ""].filter(Boolean)
  if (sections.length === 0) return task.length > 0 ? task : [{ kind: "text", text: "[continue]" }]
  const lead: AntigravityACP.PromptPart = { kind: "text", text: sections.join("\n\n") }
  return [lead, ...taskParts]
}

/**
 * The history that fits `budget` bytes, oldest first. The user's own messages carry the task, so they are kept
 * before any reply: when the history is too long, every entry is first capped at a quarter of the budget, the user
 * entries are kept, and the replies fill what is left from the newest back. The reply that crosses the budget is
 * trimmed to the room left rather than ending the walk, so one long reply cannot push out everything before it.
 */
function fitHistory(history: readonly string[], budget: number): string {
  if (history.length === 0 || budget <= 0) return ""
  const full = history.join("\n\n")
  if (utf8Bytes(full) <= budget) return full
  // The checkpoint that opens a compacted history holds everything before it, so it outlives the turns
  // after it: a summary that dropped it would lose the session's earlier work.
  if (history.length > 1 && history[0].startsWith(CHECKPOINT_ENTRY)) {
    const checkpoint = trimEntry(history[0], Math.floor(budget / 2))
    const rest = fitHistory(history.slice(1), budget - utf8Bytes(checkpoint) - utf8Bytes("\n\n"))
    return rest ? `${checkpoint}\n\n${rest}` : checkpoint
  }
  if (history.length === 1) return trimEntry(history[0], budget)
  const separatorBytes = utf8Bytes("\n\n")
  const room = budget - utf8Bytes(OMITTED_HISTORY) - separatorBytes
  if (room <= 0) return sliceTailBytes(history[history.length - 1], budget)
  const capped = history.map((entry) => trimEntry(entry, Math.floor(room / 4)))
  const cost = (entry: string) => utf8Bytes(entry) + separatorBytes
  const users = capped.flatMap((entry, index) => (entry.startsWith("[User]: ") ? [index] : []))
  const userBytes = users.reduce((total, index) => total + cost(capped[index]), 0)
  // Too many user messages to keep them all: the newest entries win, whoever wrote them.
  const pinned = userBytes <= room / 2 ? users : []
  const kept = new Map(pinned.map((index) => [index, capped[index]]))
  let left = room - (pinned === users ? userBytes : 0)
  for (let index = capped.length - 1; index >= 0 && left > separatorBytes; index -= 1) {
    if (kept.has(index)) continue
    const entry = cost(capped[index]) <= left ? capped[index] : trimEntry(capped[index], left - separatorBytes)
    if (!entry) break
    kept.set(index, entry)
    left -= cost(entry)
  }
  const ordered = [...kept.entries()].sort((a, b) => a[0] - b[0])
  const body = ordered.map((item) => item[1])
  const complete = ordered.length === capped.length && ordered.every((item) => item[1] === history[item[0]])
  if (complete) return body.join("\n\n")
  return [OMITTED_HISTORY, ...body].join("\n\n")
}

function trimEntry(entry: string, maxBytes: number): string {
  if (maxBytes <= 0) return ""
  if (utf8Bytes(entry) <= maxBytes) return entry
  const markerBytes = utf8Bytes(ENTRY_TRUNCATED)
  if (maxBytes <= markerBytes) return sliceTailBytes(entry, maxBytes)
  const available = maxBytes - markerBytes
  const head = sliceHeadBytes(entry, Math.floor(available / 2))
  const tail = sliceTailBytes(entry, available - utf8Bytes(head))
  return `${head}${ENTRY_TRUNCATED}${tail}`
}

function capToolPayload(text: string): string {
  if (utf8Bytes(text) <= MAX_TOOL_BYTES) return text
  const headBudget = Math.max(0, MAX_TOOL_BYTES - utf8Bytes(TOOL_TRUNCATED))
  return `${sliceHeadBytes(text, headBudget)}${TOOL_TRUNCATED}`
}

function utf8Bytes(text: string): number {
  return encoder.encode(text).byteLength
}

function sliceHeadBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ""
  let used = 0
  let index = 0
  while (index < text.length) {
    const codePoint = text.codePointAt(index) ?? 0
    const width = codePoint > 0xffff ? 2 : 1
    const bytes = codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4
    if (used + bytes > maxBytes) break
    used += bytes
    index += width
  }
  return text.slice(0, index)
}

function sliceTailBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ""
  let used = 0
  let index = text.length
  while (index > 0) {
    const unit = text.charCodeAt(index - 1)
    const pair =
      unit >= 0xdc00 &&
      unit <= 0xdfff &&
      index >= 2 &&
      text.charCodeAt(index - 2) >= 0xd800 &&
      text.charCodeAt(index - 2) <= 0xdbff
    const width = pair ? 2 : 1
    const bytes = pair ? 4 : unit <= 0x7f ? 1 : unit <= 0x7ff ? 2 : 3
    if (used + bytes > maxBytes) break
    used += bytes
    index -= width
  }
  return text.slice(index)
}

function renderMessage(message: Exclude<LanguageModelV3Prompt[number], { role: "system" }>) {
  return message.content
    .map((part) => {
      switch (part.type) {
        case "text":
          return part.text
        case "file":
          return `[file: ${part.filename ?? part.mediaType}]`
        case "tool-call":
          return `[tool call ${part.toolName}]: ${capToolPayload(stringify(part.input))}`
        case "tool-result":
          return `[tool result ${part.toolName}]: ${capToolPayload(renderOutput(part.output))}`
        default:
          return ""
      }
    })
    .filter((text) => text.length > 0)
    .join("\n")
}

function renderOutput(output: { type: string; value?: unknown; reason?: string }): string {
  if (output.type === "text" || output.type === "error-text") return String(output.value ?? "")
  if (output.type === "json" || output.type === "error-json") return stringify(output.value)
  if (output.type === "execution-denied") return `[denied${output.reason ? `: ${output.reason}` : ""}]`
  if (output.type === "content" && Array.isArray(output.value))
    return output.value
      .map((item: { type?: string; text?: string }) => (item.type === "text" ? (item.text ?? "") : `[${item.type}]`))
      .join("\n")
  return ""
}

function stringify(value: unknown) {
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value) ?? ""
  } catch {
    return String(value)
  }
}

/** The agent takes images as base64 data, so a link it cannot fetch is passed on as text. */
function imagePart(data: Uint8Array | string | URL, mediaType: string): AntigravityACP.PromptPart {
  if (data instanceof Uint8Array) return { kind: "image", data: base64(data), mimeType: mediaType }
  if (typeof data === "string") return { kind: "image", data, mimeType: mediaType }
  const inline = /^data:([^;,]+)?(?:;[^,]*)?;base64,(.*)$/s.exec(data.href)
  if (inline) return { kind: "image", data: inline[2], mimeType: inline[1] ?? mediaType }
  return { kind: "text", text: `[image: ${data.href}]` }
}

function base64(bytes: Uint8Array) {
  let binary = ""
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
  }
  return btoa(binary)
}

export interface Renderer {
  readonly push: (update: AntigravityACP.Update) => LanguageModelV3StreamPart[]
  /** The stream parts that settle the tool calls still running when the turn ends. */
  readonly end: () => LanguageModelV3StreamPart[]
}

interface Call {
  readonly toolName: string
  args: unknown
  title: string | undefined
  settled: boolean
}

/**
 * The agent updates a tool call until it finishes, but OpenCode rejects a repeated call or result id.
 * So a call keeps the name it first had and is emitted with its result once, when it completes or
 * fails. The calls are provider executed: OpenCode has no tools with these names to run.
 *
 * With `finalOnly`, the text is held and only the agent's last message is emitted, when the turn
 * ends. The agent sometimes takes another step after answering and writes the answer again, which
 * would leave a summary or a title in two copies; a new message after any other update replaces
 * the one before it.
 *
 * The agent interleaves its text and thoughts with its tool calls. OpenCode keeps one part per
 * text or reasoning id, so each run of text between tool calls gets its own id and is closed when a
 * tool call begins, and the call's input is started there, so the parts keep the order the agent
 * produced them in. Reusing one id would fold every paragraph of the turn into the first part,
 * ahead of all its tool calls.
 */
export function makeRenderer(
  options: { readonly finalOnly?: boolean; readonly tools?: readonly AntigravityACP.OpenCodeTool[] } = {},
): Renderer {
  const calls = new Map<string, Call>()
  const offeredTools = options.tools ?? []
  let held = ""
  let stepped = false
  let segment = 0
  const open: { text?: string; reasoning?: string } = {}
  const delta = (kind: "text" | "reasoning", text: string): LanguageModelV3StreamPart[] => {
    const current = open[kind]
    const id = current ?? (segment === 0 ? kind : `${kind}-${segment}`)
    open[kind] = id
    const start: LanguageModelV3StreamPart[] =
      current !== undefined ? [] : [kind === "text" ? { type: "text-start", id } : { type: "reasoning-start", id }]
    return [
      ...start,
      kind === "text" ? { type: "text-delta", id, delta: text } : { type: "reasoning-delta", id, delta: text },
    ]
  }
  /** Ends the open text and reasoning, so whatever the agent says next starts a new part. */
  const close = (): LanguageModelV3StreamPart[] => {
    const parts: LanguageModelV3StreamPart[] = []
    if (open.reasoning !== undefined) parts.push({ type: "reasoning-end", id: open.reasoning })
    if (open.text !== undefined) parts.push({ type: "text-end", id: open.text })
    if (parts.length > 0) segment += 1
    open.reasoning = undefined
    open.text = undefined
    return parts
  }
  const settle = (id: string, call: Call, status: string, isError: boolean): LanguageModelV3StreamPart[] => {
    call.settled = true
    return [
      {
        type: "tool-call",
        toolCallId: id,
        toolName: call.toolName,
        input: JSON.stringify(call.args ?? {}),
        providerExecuted: true,
      },
      {
        type: "tool-result",
        toolCallId: id,
        toolName: call.toolName,
        result: { status, title: call.title ?? call.toolName },
        isError,
      },
    ]
  }
  return {
    push: (update) => {
      if (update.kind === "message") {
        if (!options.finalOnly) return delta("text", update.text)
        if (stepped) held = ""
        stepped = false
        held += update.text
        return []
      }
      if (options.finalOnly && held.length > 0 && update.kind !== "context") stepped = true
      if (update.kind === "thought") return delta("reasoning", update.text)
      if (update.kind === "context") return []
      const reported = update.call
      let call = calls.get(reported.toolCallId)
      const started: LanguageModelV3StreamPart[] = []
      const normalized = normalizeToolCall(reported, offeredTools, call?.toolName)
      if (!call) {
        call = {
          toolName: normalized.toolName ?? reported.title ?? "unknown",
          args: normalized.args,
          title: normalized.title,
          settled: false,
        }
        calls.set(reported.toolCallId, call)
        started.push(...close(), {
          type: "tool-input-start",
          id: reported.toolCallId,
          toolName: call.toolName,
          providerExecuted: true,
        })
      } else if (!call.settled) {
        if (normalized.args !== undefined) call.args = normalized.args
        if (normalized.title !== undefined) call.title = normalized.title
      }
      if (call.settled) return started
      if (reported.status === "completed") return [...started, ...settle(reported.toolCallId, call, "completed", false)]
      if (reported.status === "failed") return [...started, ...settle(reported.toolCallId, call, "failed", true)]
      return started
    },
    end: () => {
      const text: LanguageModelV3StreamPart[] = held.length > 0 ? delta("text", held) : []
      held = ""
      return [
        ...text,
        ...close(),
        ...[...calls].flatMap(([id, call]) => (call.settled ? [] : settle(id, call, "incomplete", true))),
      ]
    },
  }
}

/**
 * The guidance appended to Antigravity's system prompt: OpenCode's runtime note, the agent's role and OpenCode's
 * instructions, in that order. When it exceeds `MAX_SYSTEM_APPEND_BYTES`, bytes go first to the runtime note, the
 * role and the user's own instructions, then to other guidance such as Code Mode, and last to the skill catalog. A
 * block that does not fit keeps its head, so the start of the user's instructions (their AGENTS.md) always survives.
 * Any such cut is reported through `warn` with the input size, the cap and the keys of the trimmed and dropped blocks.
 */
export function buildSystemPromptAppend(
  tools: readonly AntigravityACP.OpenCodeTool[],
  role?: string,
  instructions?: string | readonly InstructionEntry[],
  warn: Warn = defaultWarn,
): string | undefined {
  const blocks: Array<{ readonly key: string; readonly text: string; readonly tier: number }> = []
  if (tools.length > 0) {
    const names = tools.map((tool) => AntigravityACP.shortToolName(tool.name))
    blocks.push({
      key: "runtime",
      tier: 0,
      text: [
        "<runtime_info>You are running inside OpenCode. Mention this only when asked.</runtime_info>",
        `OpenCode exposes its full toolset on the \`opencode\` MCP server (${names.join(", ")}); they appear as \`mcp_opencode_*\` tools, possibly with a server id segment such as \`mcp_opencode_<id>_execute\`.`,
        "Prefer these OpenCode tools over Antigravity's built-in equivalents whenever one exists (OpenCode `subagent` over `invoke_subagent`, `question` over `ask_question`, `todowrite` over `update_steps`, and `execute` for OpenCode Code Mode tools such as `artifact_create`, `session_send`, `session_search`, `opencode`, `automation`, `machine`, `generate_image`, `generate_video`, etc.) so tool behavior stays consistent across all OpenCode providers.",
        ...(names.includes("execute")
          ? [
              "NEVER call Antigravity's built-in `run_command` inside OpenCode (it is denied when `OPENCODE_ACP=1`). For all shell commands, call OpenCode `execute` directly with `{ code: string, timeout?: number, background?: boolean }` (`await tools.shell({ command, workdir })`, with `background: true` for long-running commands) without reading `execute.json` first: `tools.shell` runs inside OpenCode's persistent process daemon (`opencode-pty`) so commands survive planned OpenCode server restarts, whereas built-in `run_command` terminates when `agy acp` exits.",
              "Keep `execute` return values under 9 KB (filter, slice, or summarize inside JS before returning) so Antigravity returns results inline instead of spilling to `.system_generated/steps/*/output.txt` and wasting extra `read_file` turns.",
            ]
          : []),
      ].join("\n"),
    })
  }
  if (role && role.trim().length > 0) {
    blocks.push({ key: "role", tier: 0, text: `# Agent role (from OpenCode)\n${role.trim()}` })
  }
  const entries: readonly InstructionEntry[] =
    typeof instructions === "string" ? [{ key: "core/instructions", text: instructions }] : (instructions ?? [])
  for (const entry of entries) {
    const text = entry.text.trim()
    if (text.length > 0) blocks.push({ key: entry.key, tier: instructionTier(entry.key), text })
  }
  if (blocks.length === 0) return undefined
  const joined = blocks.map((block) => block.text).join("\n\n")
  const bytes = utf8Bytes(joined)
  if (bytes <= MAX_SYSTEM_APPEND_BYTES) return joined
  const trimmed: string[] = []
  const dropped: string[] = []
  const separatorBytes = utf8Bytes("\n\n")
  const fitted = new Map<number, string>()
  let left = MAX_SYSTEM_APPEND_BYTES
  for (const tier of [0, 1, 2]) {
    blocks.forEach((block, index) => {
      if (block.tier !== tier) return
      // Every kept block after the first costs a separator; charge it up front so the total never overshoots.
      const room = left - (fitted.size > 0 ? separatorBytes : 0)
      if (utf8Bytes(block.text) <= room) {
        fitted.set(index, block.text)
        left = room - utf8Bytes(block.text)
        return
      }
      if (room < MIN_PARTIAL_BYTES) {
        dropped.push(block.key)
        return
      }
      const head = trimHead(block.text, room)
      fitted.set(index, head)
      trimmed.push(block.key)
      left = room - utf8Bytes(head)
    })
  }
  const result = [...fitted.entries()]
    .sort((a, b) => a[0] - b[0])
    .map((item) => item[1])
    .join("\n\n")
  warn(SYSTEM_APPEND_TRIM_WARNING, {
    bytes,
    cap: MAX_SYSTEM_APPEND_BYTES,
    fittedBytes: utf8Bytes(result),
    trimmed,
    dropped,
  })
  return result
}

function instructionTier(key: string): number {
  if (ESSENTIAL_KEYS.has(key) || key.startsWith("api/")) return 0
  if (EXPENDABLE_KEYS.has(key)) return 2
  return 1
}

/** OpenCode's instructions arrive as keyed entries from the session hook, or as one string from older callers. */
function readInstructions(value: unknown): string | readonly InstructionEntry[] | undefined {
  if (typeof value === "string") return value
  if (!Array.isArray(value)) return undefined
  return value.filter(
    (entry): entry is InstructionEntry =>
      typeof entry === "object" && entry !== null && typeof entry.key === "string" && typeof entry.text === "string",
  )
}

/** The head of `text` within `maxBytes`, marked as cut, so a block's opening (its most important part) survives. */
function trimHead(text: string, maxBytes: number): string {
  const markerBytes = utf8Bytes(ENTRY_TRUNCATED)
  if (maxBytes <= markerBytes) return sliceHeadBytes(text, maxBytes)
  return `${sliceHeadBytes(text, maxBytes - markerBytes)}${ENTRY_TRUNCATED}`.trimEnd()
}

function asSchemaObject(schema: unknown): Record<string, unknown> {
  return typeof schema === "object" && schema !== null && !Array.isArray(schema)
    ? (schema as Record<string, unknown>)
    : { type: "object", properties: {} }
}

function normalizeToolCall(
  reported: AntigravityACP.ToolCall,
  tools: readonly AntigravityACP.OpenCodeTool[],
  existingName?: string,
): { readonly toolName: string | undefined; readonly args: unknown; readonly title: string | undefined } {
  const matched =
    reported.toolName !== undefined ? AntigravityACP.resolveOpenCodeTool(reported.toolName, tools) : undefined
  const resolvedName =
    matched?.name ??
    (reported.toolName !== undefined ? AntigravityACP.openCodeToolShortName(reported.toolName, tools) : undefined) ??
    (existingName !== undefined && (tools.some((tool) => tool.name === existingName) || existingName === "subagent")
      ? existingName
      : undefined)
  if (!resolvedName) return { toolName: reported.toolName, args: reported.args, title: reported.title }
  const keepSummary = matched ? AntigravityACP.declaresSchemaProperty(matched.inputSchema, "toolSummary") : false
  const args = keepSummary ? reported.args : stripToolSummary(reported.args)
  const description =
    resolvedName === "subagent" &&
    typeof args === "object" &&
    args !== null &&
    typeof (args as { description?: unknown }).description === "string"
      ? (args as { description: string }).description
      : undefined
  const title = description ?? (reported.title?.includes(AntigravityACP.MCP_TOOL_PREFIX) ? undefined : reported.title)
  return {
    toolName: resolvedName,
    args,
    title,
  }
}

function stripToolSummary(args: unknown): unknown {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return args
  if (!("toolSummary" in args)) return args
  const { toolSummary: _ignored, ...rest } = args as Record<string, unknown>
  return rest
}

/** A turn cut off by its budget, or refused, must not look like a normal finish. */
export function finishReason(stopReason: string): LanguageModelV3FinishReason {
  const unified =
    stopReason === "end_turn"
      ? "stop"
      : stopReason === "max_tokens" || stopReason === "max_turn_requests"
        ? "length"
        : stopReason === "refusal"
          ? "content-filter"
          : "other"
  return { unified, raw: stopReason }
}

/**
 * The turn's usage sums every model request the agent made, each resending its context, so it is no
 * measure of the context. Input is the agent's own context count instead, and zero when it sent none:
 * an inflated count would make OpenCode compact a conversation the agent keeps itself.
 */
export function usage(turn: Pick<AntigravityACP.Turn, "usage" | "context">) {
  const context = turn.context ?? 0
  return {
    inputTokens: {
      total: context,
      noCache: context,
      cacheRead: 0,
      cacheWrite: 0,
    },
    outputTokens: {
      total: turn.usage?.output ?? 0,
      text: turn.usage?.output ?? 0,
      reasoning: turn.usage?.thought ?? 0,
    },
  }
}
