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

/** Tool name Antigravity ACP emits for OpenCode's `subagent` MCP tool. */
export const ACP_SUBAGENT_TOOL = "mcp_opencode_subagent"

export interface SubagentInput {
  readonly agent: string
  readonly description: string
  readonly prompt: string
  readonly model?: string
  readonly sessionID?: string
}

export interface SubagentAvailability {
  readonly description: string
  readonly systemPromptAppend: string
}

export interface SubagentBridge {
  /** Returns tool metadata and system prompt guidance when this session may spawn OpenCode subagents. */
  readonly describe: (sessionID: string, agent?: string) => Promise<SubagentAvailability | undefined>
  /** Executes OpenCode's `subagent` tool on behalf of the owning Antigravity conversation. */
  readonly call: (
    sessionID: string,
    agent: string | undefined,
    input: SubagentInput,
  ) => Promise<{ readonly text: string; readonly isError?: boolean }>
}

export interface NewSessionOptions {
  readonly sessionID: string
  readonly agent?: string
  readonly subagent: SubagentAvailability
}

export interface Options {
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
  /** Exposes OpenCode's `subagent` tool to primary Antigravity conversations over a local MCP bridge. */
  readonly subagent?: SubagentBridge
  /** Reads a file for the agent. The agent may only ask when this is set. */
  readonly readTextFile?: (request: ReadTextFileRequest) => ReadTextFileResponse | Promise<ReadTextFileResponse>
  /** Writes a file for the agent. The agent may only ask when this is set. */
  readonly writeTextFile?: (request: WriteTextFileRequest) => WriteTextFileResponse | Promise<WriteTextFileResponse>
}

export class Failed extends Schema.TaggedError<Failed>()("AntigravityACP.Failed", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}
