export * as AntigravityLanguageModel from "./antigravity-language-model.js"

import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3FinishReason,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
} from "@ai-sdk/provider"
import { Provider } from "@opencode/schema/provider"
import type { AntigravityACP } from "../antigravity/acp.js"
import type { AntigravitySession } from "../antigravity/session.js"

/** OpenCode names the session of every request in this header. */
export const SESSION_HEADER = "x-opencode-session-id"
/** Set by the session hook. */
export const KIND_HEADER = "x-opencode-antigravity-kind"
export const AGENT_HEADER = "x-opencode-antigravity-agent"

export interface Dependencies {
  readonly run: (
    request: AntigravitySession.Request,
    onUpdate: (update: AntigravityACP.Update) => void,
    signal: AbortSignal,
  ) => Promise<AntigravityACP.Turn>
}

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
    const request: AntigravitySession.Request = {
      sessionID: headers[SESSION_HEADER],
      agent: headers[AGENT_HEADER],
      kind,
      model: this.modelId,
      slug: typeof settings?.slug === "string" ? settings.slug : undefined,
      effort: typeof settings?.effort === "string" ? settings.effort : undefined,
      prompt: readPrompt(options, kind),
    }
    const renderer = makeRenderer({ finalOnly: kind !== undefined && kind !== "primary" })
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
 * The host's system prompt is not forwarded: it describes OpenCode's tools, which the agent does
 * not have, and the agent reads the project's instruction files itself.
 *
 * Every user message since the agent last replied is sent, so steers delivered together all reach it.
 *
 * A request outside the session's conversation, such as a compaction summary or a title, runs in a
 * fresh CLI conversation that has seen nothing, so it is sent the whole request as one transcript:
 * its instructions, every message, then the task. Sent only the task, a compaction summary has
 * nothing to summarize and comes back with "(none)" in every section.
 */
export function readPrompt(
  options: Pick<LanguageModelV3CallOptions, "prompt">,
  kind?: string,
): AntigravityACP.PromptPart[] {
  if (kind !== undefined && kind !== "primary") return readRequest(options.prompt)
  const replied = options.prompt.findLastIndex((message) => message.role === "assistant")
  const fresh = options.prompt.slice(replied + 1).flatMap(userParts)
  if (fresh.length > 0) return fresh
  const last = options.prompt.findLast((message) => userParts(message).length > 0)
  return last ? userParts(last) : [{ kind: "text", text: "[continue]" }]
}

/**
 * The whole request as text, with the parts of its last user message, the task, after the
 * transcript it is about.
 */
function readRequest(prompt: LanguageModelV3Prompt): AntigravityACP.PromptPart[] {
  const last = prompt.findLastIndex((message) => message.role === "user")
  const system = prompt.flatMap((message) => (message.role === "system" && message.content ? [message.content] : []))
  const history = prompt.slice(0, last === -1 ? prompt.length : last).flatMap((message) => {
    if (message.role === "system") return []
    const text = renderMessage(message)
    if (!text) return []
    const role = message.role === "user" ? "User" : message.role === "tool" ? "Tool" : "Assistant"
    return [`[${role}]: ${text}`]
  })
  const task = last === -1 ? [] : userParts(prompt[last])
  const sections = [
    system.length > 0 ? `<instructions>\n${system.join("\n\n")}\n</instructions>` : "",
    history.length > 0 ? `<conversation>\n${history.join("\n\n")}\n</conversation>` : "",
  ].filter(Boolean)
  if (sections.length === 0) return task.length > 0 ? task : [{ kind: "text", text: "[continue]" }]
  return [{ kind: "text", text: sections.join("\n\n") }, ...task]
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
          return `[tool call ${part.toolName}]: ${stringify(part.input)}`
        case "tool-result":
          return `[tool result ${part.toolName}]: ${renderOutput(part.output)}`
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

function userParts(message: LanguageModelV3CallOptions["prompt"][number]): AntigravityACP.PromptPart[] {
  if (message.role !== "user") return []
  return message.content.flatMap((part): AntigravityACP.PromptPart[] => {
    if (part.type === "text") return part.text.length > 0 ? [{ kind: "text", text: part.text }] : []
    if (part.type === "file" && part.mediaType.startsWith("image/")) return [imagePart(part.data, part.mediaType)]
    return []
  })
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
 * The agent opens no ACP session for a subagent. The subagent's tool calls come in the parent's
 * stream with its conversation id before the call id, so they are titled with the subagent that
 * made them: the role of the `invoke_subagent` call it answers, matched in the order they started.
 *
 * With `finalOnly`, the text is held and only the agent's last message is emitted, when the turn
 * ends. The agent sometimes takes another step after answering and writes the answer again, which
 * would leave a summary or a title in two copies; a new message after any other update replaces
 * the one before it.
 */
export function makeRenderer(options: { readonly finalOnly?: boolean } = {}): Renderer {
  const calls = new Map<string, Call>()
  let held = ""
  let stepped = false
  const roles: string[] = []
  const subagents = new Map<string, string>()
  const subagentOf = (id: string) => {
    const separator = id.indexOf(":")
    if (separator <= 0) return undefined
    const conversation = id.slice(0, separator)
    const known = subagents.get(conversation)
    if (known) return known
    const label = roles[subagents.size] ?? `subagent ${conversation.slice(0, 8)}`
    subagents.set(conversation, label)
    return label
  }
  const settle = (id: string, call: Call, status: string, isError: boolean): LanguageModelV3StreamPart[] => {
    call.settled = true
    const subagent = subagentOf(id)
    const title = call.title ?? call.toolName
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
        result: subagent ? { status, title: `${subagent} › ${title}`, subagent } : { status, title },
        isError,
      },
    ]
  }
  return {
    push: (update) => {
      if (update.kind === "message") {
        if (!options.finalOnly) return [{ type: "text-delta", id: "text", delta: update.text }]
        if (stepped) held = ""
        stepped = false
        held += update.text
        return []
      }
      if (options.finalOnly && held.length > 0 && update.kind !== "context") stepped = true
      if (update.kind === "thought") return [{ type: "reasoning-delta", id: "reasoning", delta: update.text }]
      if (update.kind === "context") return []
      const reported = update.call
      let call = calls.get(reported.toolCallId)
      if (!call) {
        call = {
          toolName: reported.toolName ?? reported.title ?? "unknown",
          args: reported.args,
          title: reported.title,
          settled: false,
        }
        calls.set(reported.toolCallId, call)
        if (call.toolName === "invoke_subagent") roles.push(roleOf(reported.args) ?? `subagent ${roles.length + 1}`)
      } else if (!call.settled) {
        if (reported.args !== undefined) call.args = reported.args
        if (reported.title !== undefined) call.title = reported.title
      }
      if (call.settled) return []
      if (reported.status === "completed") return settle(reported.toolCallId, call, "completed", false)
      if (reported.status === "failed") return settle(reported.toolCallId, call, "failed", true)
      return []
    },
    end: () => {
      const text: LanguageModelV3StreamPart[] = held.length > 0 ? [{ type: "text-delta", id: "text", delta: held }] : []
      held = ""
      return [
        ...text,
        ...[...calls].flatMap(([id, call]) => (call.settled ? [] : settle(id, call, "incomplete", true))),
      ]
    },
  }
}

function roleOf(args: unknown) {
  if (typeof args !== "object" || args === null) return undefined
  const role = (args as { Role?: unknown }).Role
  return typeof role === "string" && role.length > 0 ? role : undefined
}

/**
 * A turn cut off by its budget, or refused, must not look like a normal finish. A cancelled turn
 * that gets here was cancelled for a steer, which OpenCode delivers once the step ends normally; a
 * turn the user stopped fails through its abort signal instead.
 */
export function finishReason(stopReason: string): LanguageModelV3FinishReason {
  const unified =
    stopReason === "end_turn" || stopReason === "cancelled"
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
