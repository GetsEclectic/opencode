export * as HostedTools from "./hosted-tools.js"

import type { ToolCall } from "@opencode/ai/effect"
import type { Tool } from "../../tool.js"
import type { SessionSchema } from "../schema.js"

export interface Outcome {
  readonly content: ReadonlyArray<Tool.Content>
  readonly isError?: boolean
}

export type Handler = (call: ToolCall, signal?: AbortSignal) => Promise<Outcome>

const handlers = new Map<string, Handler>()

/**
 * Binds the active step's `executeTool` pipeline to `sessionID` while a provider-hosted agent loop
 * (such as Antigravity ACP) is streaming a turn, so MCP tool calls from that agent execute through
 * the exact same OpenCode validation, hooks, permissions, and truncation as local tool calls.
 */
export function register(sessionID: SessionSchema.ID, handler: Handler): () => void {
  handlers.set(sessionID, handler)
  return () => {
    if (handlers.get(sessionID) === handler) handlers.delete(sessionID)
  }
}

export async function execute(sessionID: string, call: ToolCall, signal?: AbortSignal): Promise<Outcome> {
  const handler = handlers.get(sessionID)
  if (!handler) {
    return {
      content: [{ type: "text", text: `OpenCode tool executor is not active for session ${sessionID}` }],
      isError: true,
    }
  }
  return handler(call, signal)
}
