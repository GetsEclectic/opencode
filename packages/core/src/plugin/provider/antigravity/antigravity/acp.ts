export * as AntigravityACP from "./acp.js"

import type {
  ReadTextFileRequest,
  ReadTextFileResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  WriteTextFileRequest,
  WriteTextFileResponse,
} from "@agentclientprotocol/sdk"
import { Schema } from "effect"

/** The CLI lists one entry per effort level, so the same model appears several times. */
export const Model = Schema.Struct({
  slug: Schema.String,
  name: Schema.String,
})
export type Model = typeof Model.Type

/** Updates carry only the fields that changed, so every field but the id may be missing. */
export interface ToolCall {
  readonly toolCallId: string
  readonly toolName?: string
  readonly args?: unknown
  /** Where the call stands: "pending", "in_progress", "completed" or "failed". */
  readonly status?: string
  readonly title?: string
}

export type Update =
  | { readonly kind: "message"; readonly text: string }
  | { readonly kind: "thought"; readonly text: string }
  | { readonly kind: "tool-call"; readonly call: ToolCall }
  | { readonly kind: "tool-call-update"; readonly call: ToolCall }
  /** The agent's own count of the tokens now in its context, and the size of its window. */
  | { readonly kind: "context"; readonly used: number; readonly size: number }

/** A piece of the user's message. Images carry base64 data. */
export type PromptPart =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "image"; readonly data: string; readonly mimeType: string }

export interface Usage {
  readonly input: number
  readonly output: number
  readonly thought: number | undefined
  readonly cacheRead: number | undefined
  readonly cacheWrite: number | undefined
  readonly total: number
}

export interface Turn {
  /** Why the agent stopped: "end_turn", "max_tokens", "max_turn_requests", "refusal" or "cancelled". */
  readonly stopReason: string
  readonly usage: Usage | undefined
  /** The tokens in the agent's context after the turn, when the agent reported them. */
  readonly context: number | undefined
  /** The size of the model's context window, when the agent reported it in a usage update. */
  readonly contextWindow?: number
}

export interface AgentInfo {
  readonly name: string
  readonly version: string
}

export interface Session {
  readonly sessionId: string
  readonly models: readonly Model[]
  readonly currentModel: string | undefined
}

/**
 * Prefix Antigravity ACP puts on every tool exposed by our `opencode` MCP server. `agy acp` may also append
 * an 8-hex-char server suffix, so a live tool name can be `mcp_opencode_5ddde4b8_execute`; use
 * `openCodeToolShortName` rather than slicing this prefix off.
 */
export const MCP_TOOL_PREFIX = "mcp_opencode_"

/** Unsuffixed tool name Antigravity ACP may emit for OpenCode's `subagent` MCP tool. */
export const ACP_SUBAGENT_TOOL = `${MCP_TOOL_PREFIX}subagent`

const SERVER_SUFFIX = /^[0-9a-f]{8}_/

const MAX_SHORT_NAME = 50

/**
 * Maps an OpenCode tool name onto a valid, bounded MCP tool identifier for the `opencode` server.
 * Plain identifiers such as `subagent`, `execute`, `question`, and `todowrite` pass through unchanged.
 */
export function shortToolName(name: string): string {
  if (name.length <= MAX_SHORT_NAME && /^[a-zA-Z0-9_-]+$/.test(name)) return name
  const sanitized = name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, MAX_SHORT_NAME - 9)
  return `${sanitized}_${fnv1aHex(name)}`
}

export function resolveOpenCodeTool(
  acpToolName: string,
  tools: readonly OpenCodeTool[],
): OpenCodeTool | undefined {
  const short = openCodeToolShortName(acpToolName, tools)
  if (short === undefined) return undefined
  return tools.find((tool) => shortToolName(tool.name) === short)
}

/**
 * The MCP tool name inside an ACP `mcp_opencode_` tool name, or undefined for any other tool. An exact match
 * against an offered tool wins, so an OpenCode tool whose own name starts with 8 hex chars and `_` still resolves;
 * otherwise the optional 8-hex-char server suffix `agy acp` inserts is dropped.
 */
export function openCodeToolShortName(acpToolName: string, tools: readonly OpenCodeTool[] = []): string | undefined {
  if (!acpToolName.startsWith(MCP_TOOL_PREFIX)) return undefined
  const short = acpToolName.slice(MCP_TOOL_PREFIX.length)
  if (tools.some((tool) => shortToolName(tool.name) === short)) return short
  return short.replace(SERVER_SUFFIX, "")
}

export function declaresSchemaProperty(schema: Record<string, unknown>, key: string): boolean {
  const properties = schema.properties
  return typeof properties === "object" && properties !== null && !Array.isArray(properties) && key in properties
}

function fnv1aHex(value: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, "0")
}

export interface OpenCodeTool {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
}

export type ToolContent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly mimeType: string; readonly data: string }

export interface ToolBridge {
  /** Executes any OpenCode tool on behalf of the owning Antigravity conversation. */
  readonly call: (
    sessionID: string,
    name: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<{ readonly content: readonly ToolContent[]; readonly isError?: boolean }>
}

export interface NewSessionOptions {
  readonly sessionID: string
  readonly tools: readonly OpenCodeTool[]
  readonly systemPromptAppend?: string
}

export interface Options {
  /** How long the CLI gets to exit after SIGTERM before it is killed. Defaults to 5 seconds. */
  readonly killGraceMs?: number
  /** The Antigravity CLI to run. Defaults to "agy" on PATH. */
  readonly command?: string
  /** The arguments for the CLI. Defaults to ["acp"], the CLI's ACP server. */
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly clientInfo?: { readonly name: string; readonly version: string }
  /**
   * Answers the agent's permission requests.
   *
   * Without one, every request is refused, so the agent never acts on the machine on its own.
   */
  readonly permission?: (
    request: RequestPermissionRequest,
  ) => RequestPermissionResponse | Promise<RequestPermissionResponse>
  /** Exposes OpenCode's tools to primary Antigravity conversations over a local MCP bridge. */
  readonly tools?: ToolBridge
  /** Reads a file for the agent. The agent may only ask when this is set. */
  readonly readTextFile?: (request: ReadTextFileRequest) => ReadTextFileResponse | Promise<ReadTextFileResponse>
  /** Writes a file for the agent. The agent may only ask when this is set. */
  readonly writeTextFile?: (request: WriteTextFileRequest) => WriteTextFileResponse | Promise<WriteTextFileResponse>
}

export class Failed extends Schema.TaggedError<Failed>()("AntigravityACP.Failed", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}
