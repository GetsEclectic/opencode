export * as AntigravityMcpBridge from "./mcp-bridge.js"

import { randomBytes } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import type { AntigravityACP } from "./acp.js"

export const SERVER_NAME = "opencode"
export const SUBAGENT_TOOL = "subagent"
/** Name Antigravity ACP emits for `subagent` on the `opencode` MCP server. */
export const ACP_SUBAGENT_TOOL = `mcp_${SERVER_NAME}_${SUBAGENT_TOOL}`

const SUBAGENT_SCHEMA = {
  type: "object",
  properties: {
    agent: {
      type: "string",
      description: "The type of specialized OpenCode agent to use for this task.",
    },
    description: {
      type: "string",
      description: "A short 3-5 word label for the task, displayed to the user.",
    },
    prompt: {
      type: "string",
      description: "The task for the subagent to perform.",
    },
    model: {
      type: "string",
      description:
        'Optional model override ("providerID/modelID" or "providerID/modelID#variant"). Omit to use the agent\'s configured model.',
    },
    sessionID: {
      type: "string",
      description: "Send a follow-up to an existing OpenCode subagent session. Omit to start a new one.",
    },
  },
  required: ["agent", "description", "prompt"],
} as const

interface Route {
  readonly sessionID: string
  readonly agent: string | undefined
  readonly description: string
}

export interface Bridge {
  readonly register: (route: Route) => { readonly token: string; readonly url: string }
  readonly revoke: (token: string) => void
  readonly close: () => Promise<void>
}

interface JsonRpcRequest {
  readonly jsonrpc?: unknown
  readonly id?: string | number | null
  readonly method?: unknown
  readonly params?: unknown
}

/**
 * Loopback HTTP MCP server owned by one `agy acp` client.
 *
 * Each primary OpenCode session gets an unguessable `/mcp/<token>` URL so concurrent Antigravity
 * conversations inside the same CLI process route their `subagent` calls back to the exact owning
 * OpenCode session, and closing a conversation revokes its token immediately.
 */
export async function start(bridge: AntigravityACP.SubagentBridge): Promise<Bridge> {
  const routes = new Map<string, Route>()
  const server = createServer((req, res) => {
    void handle(req, res, routes, bridge).catch((error) => {
      if (!res.headersSent) {
        sendJson(res, 500, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
        })
      } else {
        res.end()
      }
    })
  })
  await listen(server)
  const address = server.address()
  if (!address || typeof address === "string") {
    server.close()
    throw new Error("Antigravity MCP bridge did not bind to a TCP port")
  }
  const port = (address as AddressInfo).port
  return {
    register: (route) => {
      const token = randomBytes(16).toString("hex")
      routes.set(token, route)
      return { token, url: `http://127.0.0.1:${port}/mcp/${token}` }
    },
    revoke: (token) => {
      routes.delete(token)
    },
    close: () =>
      new Promise<void>((resolve) => {
        routes.clear()
        server.close(() => resolve())
      }),
  }
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  routes: ReadonlyMap<string, Route>,
  bridge: AntigravityACP.SubagentBridge,
): Promise<void> {
  const path = (req.url ?? "").split("?")[0] ?? ""
  const match = /^\/mcp\/([0-9a-f]{32})$/.exec(path)
  const route = match ? routes.get(match[1]!) : undefined
  if (!route) {
    res.writeHead(404)
    res.end()
    return
  }
  if (req.method === "DELETE") {
    res.writeHead(200)
    res.end()
    return
  }
  if (req.method !== "POST") {
    res.writeHead(405)
    res.end()
    return
  }
  const raw = await readBody(req)
  let body: JsonRpcRequest
  try {
    body = JSON.parse(raw) as JsonRpcRequest
  } catch {
    sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })
    return
  }
  const hasId = body.id !== undefined && body.id !== null
  if (!hasId) {
    res.writeHead(202)
    res.end()
    return
  }
  const id = body.id as string | number
  const method = typeof body.method === "string" ? body.method : ""
  if (method === "initialize") {
    const params = asRecord(body.params)
    const protocolVersion = typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-03-26"
    sendJson(res, 200, {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: "1.0.0" },
      },
    })
    return
  }
  if (method === "server/discover" || method === "ping") {
    sendJson(res, 200, { jsonrpc: "2.0", id, result: {} })
    return
  }
  if (method === "tools/list") {
    sendJson(res, 200, {
      jsonrpc: "2.0",
      id,
      result: {
        tools: [
          {
            name: SUBAGENT_TOOL,
            description: route.description,
            inputSchema: SUBAGENT_SCHEMA,
          },
        ],
      },
    })
    return
  }
  if (method === "tools/call") {
    const params = asRecord(body.params)
    const toolName = typeof params?.name === "string" ? params.name : ""
    if (toolName !== SUBAGENT_TOOL) {
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: `Unknown OpenCode MCP tool: ${toolName}` }],
          isError: true,
        },
      })
      return
    }
    const parsed = parseSubagentInput(params?.arguments)
    if (!parsed.ok) {
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: parsed.error }],
          isError: true,
        },
      })
      return
    }
    const outcome = await bridge.call(route.sessionID, route.agent, parsed.value)
    sendJson(res, 200, {
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: outcome.text }],
        ...(outcome.isError ? { isError: true } : {}),
      },
    })
    return
  }
  sendJson(res, 200, {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  })
}

export function parseSubagentInput(
  raw: unknown,
): { readonly ok: true; readonly value: AntigravityACP.SubagentInput } | { readonly ok: false; readonly error: string } {
  const args = asRecord(raw)
  if (!args) return { ok: false, error: "Expected an object of arguments for subagent" }
  const agent = typeof args.agent === "string" ? args.agent.trim() : ""
  const description = typeof args.description === "string" ? args.description.trim() : ""
  const prompt = typeof args.prompt === "string" ? args.prompt : ""
  if (!agent) return { ok: false, error: "subagent requires a non-empty string 'agent'" }
  if (!description) return { ok: false, error: "subagent requires a non-empty string 'description'" }
  if (!prompt) return { ok: false, error: "subagent requires a non-empty string 'prompt'" }
  const model = typeof args.model === "string" && args.model.trim().length > 0 ? args.model.trim() : undefined
  const sessionID =
    typeof args.sessionID === "string" && args.sessionID.trim().length > 0 ? args.sessionID.trim() : undefined
  return {
    ok: true,
    value: {
      agent,
      description,
      prompt,
      ...(model !== undefined ? { model } : {}),
      ...(sessionID !== undefined ? { sessionID } : {}),
    },
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer | string) => chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk))
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}

function sendJson(res: ServerResponse, status: number, payload: unknown) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  })
  res.end(body)
}

function listen(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })
}
