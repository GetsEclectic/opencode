export * as AntigravityMcpBridge from "./mcp-bridge.js"

import { randomBytes } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { AntigravityACP } from "./acp.js"

export const SERVER_NAME = "opencode"
/** Stay below Antigravity ACP's ~9 KB inline threshold so `execute` outputs don't spill to disk. */
export const MAX_EXECUTE_BYTES = 8_000
const EXECUTE_HEAD_BYTES = 4_800
const EXECUTE_TAIL_BYTES = 2_600
const utf8Encoder = new TextEncoder()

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
      const rawContent = outcome.content.map((part) =>
        part.type === "image"
          ? { type: "image" as const, data: part.data, mimeType: part.mimeType }
          : { type: "text" as const, text: part.text },
      )
      const content =
        AntigravityACP.shortToolName(tool.name) === "execute" ? capExecuteContent(rawContent) : rawContent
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
 * Caps `execute` text output to at most `maxBytes` UTF-8 bytes (preserving head, tail, and UTF-8
 * character boundaries) so Antigravity ACP returns results inline instead of spilling to a file.
 */
export function capExecuteText(text: string, maxBytes = MAX_EXECUTE_BYTES): string {
  const originalBytes = utf8Bytes(text)
  if (originalBytes <= maxBytes) return text
  const notice = `\n\n...[truncated: ${originalBytes} bytes -> capped at ${maxBytes} bytes; filter/slice inside execute JS to stay under 8 KB]...\n\n`
  const noticeBytes = utf8Bytes(notice)
  const available = maxBytes - noticeBytes
  if (available <= 0) return sliceHeadBytes(text, maxBytes)
  const headBudget =
    maxBytes === MAX_EXECUTE_BYTES
      ? Math.min(EXECUTE_HEAD_BYTES, available)
      : Math.floor(available * (EXECUTE_HEAD_BYTES / (EXECUTE_HEAD_BYTES + EXECUTE_TAIL_BYTES)))
  const tailBudget =
    maxBytes === MAX_EXECUTE_BYTES ? Math.min(EXECUTE_TAIL_BYTES, available - headBudget) : available - headBudget
  const head = sliceHeadBytes(text, headBudget)
  const tail = sliceTailBytes(text, Math.min(tailBudget, Math.max(0, available - utf8Bytes(head))))
  return `${head}${notice}${tail}`
}

function capExecuteContent(
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>,
  maxBytes = MAX_EXECUTE_BYTES,
) {
  const textParts = content.filter((part): part is { type: "text"; text: string } => part.type === "text")
  if (textParts.length === 0) return content
  const combined = textParts.length === 1 ? textParts[0]!.text : textParts.map((part) => part.text).join("\n")
  if (utf8Bytes(combined) <= maxBytes) return content
  const capped = capExecuteText(combined, maxBytes)
  const images = content.filter((part) => part.type === "image")
  return [{ type: "text" as const, text: capped }, ...images]
}

function utf8Bytes(text: string): number {
  return utf8Encoder.encode(text).byteLength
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
