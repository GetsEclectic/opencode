export * as AntigravityMcpBridge from "./mcp-bridge.js"

import { randomBytes } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { AntigravityACP } from "./acp.js"

export const SERVER_NAME = "opencode"

interface Route {
  readonly sessionID: string
  tools: readonly AntigravityACP.OpenCodeTool[]
}

export interface Bridge {
  readonly register: (route: {
    readonly sessionID: string
    readonly tools: readonly AntigravityACP.OpenCodeTool[]
  }) => { readonly token: string; readonly url: string }
  readonly update: (token: string, tools: readonly AntigravityACP.OpenCodeTool[]) => void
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
 * Each primary OpenCode session gets an unguessable `/mcp/<token>` URL exposing the exact same
 * OpenCode toolset offered to direct LLM providers and `claude-agent`, routed back to the owning
 * OpenCode session. Closing a conversation revokes its token immediately.
 */
export async function start(bridge: AntigravityACP.ToolBridge): Promise<Bridge> {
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
      routes.set(token, { sessionID: route.sessionID, tools: route.tools })
      return { token, url: `http://127.0.0.1:${port}/mcp/${token}` }
    },
    update: (token, tools) => {
      const existing = routes.get(token)
      if (existing) existing.tools = tools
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
  bridge: AntigravityACP.ToolBridge,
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
        tools: route.tools.map((tool) => ({
          name: AntigravityACP.shortToolName(tool.name),
          description: tool.description,
          inputSchema: normalizeInputSchema(tool.inputSchema),
        })),
      },
    })
    return
  }
  if (method === "tools/call") {
    const params = asRecord(body.params)
    const requestedName = typeof params?.name === "string" ? params.name : ""
    const tool = route.tools.find((candidate) => AntigravityACP.shortToolName(candidate.name) === requestedName)
    if (!tool) {
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: `Unknown OpenCode MCP tool: ${requestedName}` }],
          isError: true,
        },
      })
      return
    }
    const rawArgs = params?.arguments === undefined ? {} : asRecord(params.arguments)
    if (!rawArgs) {
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: `Expected an object of arguments for ${tool.name}` }],
          isError: true,
        },
      })
      return
    }
    const args = sanitizeArguments(rawArgs, tool.inputSchema)
    const abort = new AbortController()
    const onClose = () => abort.abort()
    res.once("close", onClose)
    try {
      const outcome = await bridge.call(route.sessionID, tool.name, args, abort.signal)
      const content = outcome.content.map((part) =>
        part.type === "image"
          ? { type: "image" as const, data: part.data, mimeType: part.mimeType }
          : { type: "text" as const, text: part.text },
      )
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          content: content.length > 0 ? content : [{ type: "text", text: "" }],
          ...(outcome.isError ? { isError: true } : {}),
        },
      })
    } finally {
      res.off("close", onClose)
    }
    return
  }
  sendJson(res, 200, {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  })
}

/**
 * Antigravity adds an internal `toolSummary` field to MCP tool calls; strip it unless the
 * OpenCode tool explicitly declares `toolSummary` in its input schema.
 */
export function sanitizeArguments(
  raw: Record<string, unknown>,
  schema: Record<string, unknown>,
): Record<string, unknown> {
  if (!("toolSummary" in raw) || AntigravityACP.declaresSchemaProperty(schema, "toolSummary")) return raw
  const { toolSummary: _ignored, ...rest } = raw
  return rest
}

export function normalizeInputSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const sanitized = sanitizeSchemaNode(schema)
  const obj = asRecord(sanitized) ?? {}
  if (obj.type === "object") return obj
  return { type: "object", properties: {}, ...obj }
}

/**
 * Gemini rejects bare `{ type: "array" }` schemas without `items` (which can drop an entire MCP
 * server's tool list); supply a permissive `items` node recursively without altering valid schemas.
 */
function sanitizeSchemaNode(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(sanitizeSchemaNode)
  const obj = asRecord(node)
  if (!obj) return node
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(obj)) {
    if (key === "$schema") continue
    out[key] = sanitizeSchemaNode(value)
  }
  if (out.type === "array" && out.items === undefined) {
    out.items = { type: "object", properties: {} }
  }
  return out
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
