export * as AntigravitySession from "./session.js"

import { existsSync } from "node:fs"
import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk"
import { AntigravityACP } from "./acp.js"
import { AntigravityCatalog } from "./catalog.js"

/**
 * One CLI runs for the plugin, started on first use, and each OpenCode session gets its own CLI
 * conversation so sessions never continue each other's. A request outside a session, such as a
 * title, runs in a throwaway conversation. When the CLI dies, the next turn starts a new one, so
 * an idle CLI is closed to free its memory, and sooner when its directory is deleted.
 *
 * A conversation is sent only the latest message, so it must hold everything before it. When it
 * does not, because the CLI restarted or OpenCode rewrote the history (a compaction, an undo),
 * the session moves to a new conversation that is sent the whole history once.
 */
export interface Interface {
  readonly groups: () => readonly AntigravityCatalog.Group[]
  readonly refresh: () => Promise<readonly AntigravityCatalog.Group[]>
  readonly run: (
    request: Request,
    onUpdate: (update: AntigravityACP.Update) => void,
    signal: AbortSignal,
  ) => Promise<AntigravityACP.Turn>
  readonly remove: (sessionID: string) => Promise<void>
  readonly close: () => Promise<void>
}

export interface Request {
  readonly sessionID?: string
  /** The OpenCode agent running the turn, whose permission rules apply. */
  readonly agent?: string
  /** What the request is for. Only "primary" requests continue the session's conversation. */
  readonly kind?: string
  /** The OpenCode model id, the CLI's model without its effort level. */
  readonly model: string
  /** The CLI's model id the variant names, when one was picked. */
  readonly slug?: string
  /** The effort level the variant names, when one was picked. */
  readonly effort?: string
  /** The OpenCode tools to expose over MCP for primary conversations. */
  readonly tools?: readonly AntigravityACP.OpenCodeTool[]
  /** OpenCode instructions and role appended to the conversation's system prompt on `session/new`. */
  readonly systemPromptAppend?: string
  readonly prompt: readonly AntigravityACP.PromptPart[]
  /**
   * A primary turn's fingerprint of every message group in its prompt, the latest included. Groups
   * a conversation already saw stay whole even when a user message follows with no reply between.
   */
  readonly history?: (seen?: readonly string[]) => readonly string[]
  /**
   * Whether a conversation that saw `seen` holds every turn before the pending user input. False
   * when an intermediate turn ran outside this CLI conversation.
   */
  readonly canContinue?: (seen: readonly string[]) => boolean
  /**
   * For a primary turn in a conversation that holds the history (`seen`): all user messages added
   * since `seen`, in order, so multiple `<background-result>` notifications or queued user messages
   * arriving before the next turn are all delivered.
   */
  readonly continue?: (seen: readonly string[]) => readonly AntigravityACP.PromptPart[]
  /**
   * The whole history and the latest message, for a conversation that has not seen the history.
   * Unset when nothing comes before the latest message.
   */
  readonly seed?: () => readonly AntigravityACP.PromptPart[]
  /**
   * For a compaction: given the fingerprints of what the session's conversation has seen, the turn
   * that asks it for the summary, the summary prompt last and any messages it has not seen before
   * that as conversation to summarize. When the conversation holds the rest, this goes to it as one
   * more turn, so the agent summarizes from its own cached context instead of reading the transcript
   * again in a fresh conversation.
   */
  readonly inline?: (seen: readonly string[]) => readonly AntigravityACP.PromptPart[]
}

export interface PermissionCheck {
  readonly sessionID: string
  readonly agent?: string
  readonly action: string
  readonly resources: readonly string[]
  readonly metadata: Record<string, unknown>
}

/** The part of the ACP client the sessions use, so tests can run without the CLI. */
export interface Connection {
  readonly closed: Promise<void>
  readonly newSession: (cwd: string, options?: AntigravityACP.NewSessionOptions) => Promise<AntigravityACP.Session>
  readonly setModel: (sessionId: string, modelId: string) => Promise<void>
  readonly closeSession: (sessionId: string) => Promise<void>
  readonly prompt: (
    sessionId: string,
    prompt: readonly AntigravityACP.PromptPart[],
    onUpdate: (update: AntigravityACP.Update) => void,
    signal?: AbortSignal,
  ) => Promise<AntigravityACP.Turn>
  readonly close: () => Promise<void>
}

export interface Options {
  readonly directory: string
  readonly initial?: readonly AntigravityCatalog.Group[]
  /**
   * Asks OpenCode whether the agent may do something. Resolves true when the session's rules allow
   * it, or the user approved it.
   */
  readonly assert?: (check: PermissionCheck) => Promise<boolean>
  /** Exposes OpenCode's tools to primary Antigravity conversations over a local MCP bridge. */
  readonly tools?: AntigravityACP.ToolBridge
  /** Called when the CLI reports a model list that differs from the one known so far. */
  readonly onModels?: (groups: readonly AntigravityCatalog.Group[]) => void
  readonly connect?: (options: AntigravityACP.Options) => Promise<Connection>
  /** How long the CLI may sit idle before it is closed. Defaults to 10 minutes, and 0 or less never closes it. */
  readonly idleTimeoutMs?: number
  /**
   * How often an idle CLI's directory is checked, to close the CLI once the directory is deleted.
   * Defaults to 30 seconds, and 0 or less never checks.
   */
  readonly missingDirectoryCheckMs?: number
  readonly directoryExists?: (directory: string) => boolean
}

interface Conversation {
  readonly sessionId: string
  readonly toolSignature: string
  slug: string | undefined
  /** The fingerprints of the history this conversation holds, unset until its first turn. */
  seen?: readonly string[]
  /** A compaction ran in it, so the session's next turn starts a new conversation. */
  spent?: boolean
}

interface Owner {
  readonly sessionID: string
  readonly agent: string | undefined
}

export const make = (options: Options): Interface => {
  const connect = options.connect ?? startCLI
  const idleTimeoutMs = options.idleTimeoutMs ?? 10 * 60 * 1000
  const missingDirectoryCheckMs = options.missingDirectoryCheckMs ?? 30_000
  const directoryExists = options.directoryExists ?? existsSync
  let groups: readonly AntigravityCatalog.Group[] = options.initial ?? []
  let client: Promise<Connection> | undefined
  // A directory that never existed cannot be deleted, so only one seen at the CLI's start is checked.
  let directoryExistedAtStart = false
  // The calls using the CLI now. It is closed only when there are none.
  let active = 0
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let directoryTimer: ReturnType<typeof setInterval> | undefined
  // The conversations belong to the CLI that opened them, so they go when it goes.
  const conversations = new Map<string, Promise<Conversation>>()
  // Who a CLI conversation runs for, so its permission requests are checked against the right rules.
  const owners = new Map<string, Owner>()
  // Each OpenCode session's latest turn, so the next one waits for it.
  const queues = new Map<string, Promise<unknown>>()

  const drop = async (sessionID: string) => {
    const existing = conversations.get(sessionID)
    if (!existing) return
    conversations.delete(sessionID)
    const chat = await existing.catch(() => undefined)
    if (!chat) return
    owners.delete(chat.sessionId)
    const connection = await client?.catch(() => undefined)
    await connection?.closeSession(chat.sessionId).catch(() => {})
  }

  const clearTimers = () => {
    clearTimeout(idleTimer)
    clearInterval(directoryTimer)
    idleTimer = undefined
    directoryTimer = undefined
  }

  const forget = (stale: Promise<Connection>) => {
    if (client !== stale) return
    clearTimers()
    client = undefined
    conversations.clear()
    owners.clear()
  }

  const permit = async (request: RequestPermissionRequest): Promise<RequestPermissionResponse> => {
    const owner = owners.get(request.sessionId)
    if (!owner || !options.assert) return choose(request, false)
    // OpenCode's MCP tool bridge executes through OpenCode's own permission policy.
    if (options.tools && isOpenCodeToolPermission(request)) return choose(request, true)
    const allowed = await options
      .assert({ sessionID: owner.sessionID, agent: owner.agent, ...toPermission(request) })
      .catch(() => false)
    return choose(request, allowed)
  }

  const ensure = () => {
    if (client) return client
    directoryExistedAtStart = directoryExists(options.directory)
    const started = connect({ cwd: options.directory, permission: permit, tools: options.tools })
    client = started
    started.then(
      (connection) => connection.closed.then(() => forget(started)),
      () => forget(started),
    )
    return started
  }

  const reap = async (expected: Promise<Connection>) => {
    if (active > 0 || client !== expected) return
    // Forgotten before it closes, so a turn that arrives meanwhile starts a new CLI.
    forget(expected)
    const connection = await expected.catch(() => undefined)
    await connection?.close().catch(() => {})
  }

  const watchIdle = () => {
    clearTimers()
    const idle = client
    if (active > 0 || !idle) return
    // Neither timer may keep the process alive.
    if (idleTimeoutMs > 0) {
      idleTimer = setTimeout(() => void reap(idle), idleTimeoutMs)
      idleTimer.unref?.()
    }
    if (missingDirectoryCheckMs > 0 && directoryExistedAtStart) {
      directoryTimer = setInterval(() => {
        if (!directoryExists(options.directory)) void reap(idle)
      }, missingDirectoryCheckMs)
      directoryTimer.unref?.()
    }
  }

  /** Runs a call on the CLI, which stays open until the call settles. */
  const use = async <A>(call: (connection: Connection) => Promise<A>) => {
    active += 1
    clearTimers()
    try {
      return await call(await ensure())
    } finally {
      active -= 1
      watchIdle()
    }
  }

  const open = async (connection: Connection, sessionOptions?: AntigravityACP.NewSessionOptions) => {
    const session = await connection.newSession(options.directory, sessionOptions)
    const known = new Map(
      groups.flatMap((group) => (group.contextWindow === undefined ? [] : [[group.id, group.contextWindow] as const])),
    )
    const reported = AntigravityCatalog.group(session.models).map((group) => {
      const contextWindow = known.get(group.id)
      return contextWindow === undefined ? group : { ...group, contextWindow }
    })
    if (reported.length > 0 && !same(reported, groups)) {
      groups = reported
      options.onModels?.(reported)
    }
    return session
  }

  const learnWindow = (modelID: string, slug: string, contextWindow: number | undefined) => {
    if (contextWindow === undefined || !Number.isSafeInteger(contextWindow) || contextWindow <= 0) return
    const index = groups.findIndex(
      (group) => group.id === modelID || group.variants.some((variant) => variant.slug === slug),
    )
    if (index === -1 || groups[index]?.contextWindow === contextWindow) return
    groups = groups.map((group, position) => (position === index ? { ...group, contextWindow } : group))
    options.onModels?.(groups)
  }

  const slugOf = (request: Request) =>
    request.slug ?? AntigravityCatalog.resolveSlug(groups, request.model, request.effort) ?? request.model

  const conversation = (
    connection: Connection,
    sessionID: string,
    tools: readonly AntigravityACP.OpenCodeTool[],
    systemPromptAppend?: string,
  ) => {
    const existing = conversations.get(sessionID)
    if (existing) return existing
    const signature = toolSignature(tools)
    const sessionOptions: AntigravityACP.NewSessionOptions | undefined =
      (options.tools && tools.length > 0) || systemPromptAppend
        ? {
            sessionID,
            tools: options.tools ? tools : [],
            ...(systemPromptAppend ? { systemPromptAppend } : {}),
          }
        : undefined
    const opened = open(connection, sessionOptions).then(
      (session): Conversation => ({
        sessionId: session.sessionId,
        toolSignature: signature,
        slug: session.currentModel,
      }),
    )
    conversations.set(sessionID, opened)
    opened.catch(() => {
      if (conversations.get(sessionID) === opened) conversations.delete(sessionID)
    })
    return opened
  }

  const turn = async (
    connection: Connection,
    chat: Conversation,
    request: Request,
    onUpdate: (update: AntigravityACP.Update) => void,
    signal: AbortSignal,
    onPromptFailure?: () => Promise<void>,
  ) => {
    const slug = slugOf(request)
    if (slug !== chat.slug) {
      await connection.setModel(chat.sessionId, slug)
      chat.slug = slug
    }
    let result: AntigravityACP.Turn
    try {
      result = await connection.prompt(chat.sessionId, request.prompt, onUpdate, signal)
    } catch (error) {
      await onPromptFailure?.()
      throw error
    }
    learnWindow(request.model, slug, result.contextWindow)
    return result
  }

  return {
    groups: () => groups,
    refresh: () =>
      use(async (connection) => {
        const session = await open(connection)
        await connection.closeSession(session.sessionId).catch(() => {})
        return groups
      }),
    run: (request, onUpdate, signal) =>
      use(async (connection) => {
        const sessionID = request.sessionID
        if (sessionID !== undefined && request.kind === "compaction" && request.inline && request.history) {
          const inline = request.inline
          const history = request.history
          const held = (queues.get(sessionID) ?? Promise.resolve()).then(async () => {
            const chat = await conversations.get(sessionID)?.catch(() => undefined)
            if (!chat?.seen) return undefined
            const seen = chat.seen
            const fingerprint = history(seen)
            if (!seen.every((hash, index) => fingerprint[index] === hash)) return undefined
            if (request.canContinue && !request.canContinue(seen)) return undefined
            // Nobody approves a summary's tools, and the conversation is not continued after it.
            owners.delete(chat.sessionId)
            chat.spent = true
            const completed = await turn(connection, chat, { ...request, prompt: inline(seen) }, onUpdate, signal, () =>
              drop(sessionID),
            )
            chat.seen = fingerprint
            return completed
          })
          queues.set(
            sessionID,
            held.catch(() => {}),
          )
          const result = await held
          if (result) return result
        }
        if (sessionID === undefined || (request.kind !== undefined && request.kind !== "primary")) {
          // A request outside the conversation gets one of its own, with no one to approve its tools.
          const session = await open(connection)
          const chat: Conversation = {
            sessionId: session.sessionId,
            toolSignature: "",
            slug: session.currentModel,
          }
          try {
            return await turn(connection, chat, request, onUpdate, signal)
          } finally {
            await connection.closeSession(session.sessionId).catch(() => {})
          }
        }
        // The turns of one OpenCode session run one after another, across the conversations it moves through.
        const result = (queues.get(sessionID) ?? Promise.resolve()).then(async () => {
          const offered = request.tools ?? []
          const signature = toolSignature(offered)
          let chat = await conversation(connection, sessionID, offered, request.systemPromptAppend)
          let prompt = request.prompt
          const toolsChanged = chat.seen !== undefined && chat.toolSignature !== signature
          let nextSeen: readonly string[] | undefined
          if (request.history) {
            const previousSeen = chat.seen
            const history = request.history(previousSeen)
            const holds =
              !toolsChanged &&
              previousSeen !== undefined &&
              !chat.spent &&
              previousSeen.every((hash, index) => history[index] === hash) &&
              (request.canContinue ? request.canContinue(previousSeen) : true)
            if (previousSeen !== undefined && !holds) {
              await drop(sessionID)
              chat = await conversation(connection, sessionID, offered, request.systemPromptAppend)
            }
            if (holds && previousSeen !== undefined && request.continue) {
              prompt = request.continue(previousSeen)
            } else if (!holds && request.seed) {
              prompt = request.seed()
            }
            nextSeen = request.history(chat.seen)
          } else if (toolsChanged) {
            await drop(sessionID)
            chat = await conversation(connection, sessionID, offered, request.systemPromptAppend)
          }
          owners.set(chat.sessionId, { sessionID, agent: request.agent })
          const completed = await turn(connection, chat, { ...request, prompt }, onUpdate, signal, () =>
            drop(sessionID),
          )
          if (nextSeen !== undefined) chat.seen = nextSeen
          return completed
        })
        queues.set(
          sessionID,
          result.catch(() => {}),
        )
        return result
      }),
    remove: async (sessionID) => {
      queues.delete(sessionID)
      await drop(sessionID)
    },
    close: async () => {
      clearTimers()
      const current = client
      if (!current) return
      forget(current)
      const connection = await current.catch(() => undefined)
      await connection?.close()
    },
  }
}

/**
 * The OpenCode permission a request asks for.
 *
 * The agent names what kind of thing a tool does, and that maps onto the actions OpenCode's rules
 * are written for, so a rule that asks before edits also asks before the agent's edits.
 */
export function toPermission(request: RequestPermissionRequest): Omit<PermissionCheck, "sessionID" | "agent"> {
  const call = request.toolCall
  const kind = call.kind ?? "other"
  const action = ACTIONS[kind] ?? "antigravity"
  const paths = (call.locations ?? []).map((location) => location.path).filter((path) => path.length > 0)
  const command = kind === "execute" ? commandOf(call.rawInput) : undefined
  const resources = paths.length > 0 ? paths : command !== undefined ? [command] : call.title ? [call.title] : ["*"]
  return {
    action,
    resources,
    metadata: { title: call.title ?? undefined, kind, rawInput: call.rawInput },
  }
}

export function choose(request: RequestPermissionRequest, allowed: boolean): RequestPermissionResponse {
  const kinds = allowed ? (["allow_once", "allow_always"] as const) : (["reject_once", "reject_always"] as const)
  for (const kind of kinds) {
    const option = request.options.find((candidate) => candidate.kind === kind)
    if (option) return { outcome: { outcome: "selected", optionId: option.optionId } }
  }
  return { outcome: { outcome: "cancelled" } }
}

const ACTIONS: Record<string, string> = {
  read: "read",
  search: "grep",
  edit: "edit",
  delete: "edit",
  move: "edit",
  execute: "bash",
  fetch: "webfetch",
}

function commandOf(input: unknown) {
  if (typeof input !== "object" || input === null) return undefined
  const command = (input as { command?: unknown }).command
  if (typeof command === "string" && command.length > 0) return command
  if (Array.isArray(command) && command.every((part) => typeof part === "string")) return command.join(" ")
  return undefined
}

function toolSignature(tools: readonly AntigravityACP.OpenCodeTool[]): string {
  return tools
    .map((tool) => tool.name)
    .toSorted()
    .join("\0")
}

function isOpenCodeToolPermission(request: RequestPermissionRequest): boolean {
  const title = request.toolCall.title ?? ""
  return title.includes(AntigravityACP.MCP_TOOL_PREFIX)
}

function same(left: readonly AntigravityCatalog.Group[], right: readonly AntigravityCatalog.Group[]) {
  return JSON.stringify(left) === JSON.stringify(right)
}

// Loaded on first use, and stubbed on workerd, which cannot spawn the CLI.
const startCLI = async (options: AntigravityACP.Options): Promise<Connection> => {
  const { AntigravityACPClient } = await import("#antigravity-acp")
  return AntigravityACPClient.Client.start(options)
}
