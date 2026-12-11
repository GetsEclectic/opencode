export * as QuotaPlugin from "./quota.js"

import { define, type Context } from "@opencode/plugin/effect/plugin"
import { Quota } from "@opencode/schema/quota"
import { Clock, Duration, Effect, Option, Schema, Semaphore, Stream } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { readFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Environment } from "../environment/index.js"
import { UsageLimits } from "../usage-limits.js"
import { which } from "../util/which.js"
import type { PluginInternal } from "./internal.js"
import { ClaudeProvider } from "./provider/claude-agent/provider.js"
import { activeCredential } from "./provider/credential-settings.js"

const CACHE_TTL_MS = 30_000
const PROVIDER_TIMEOUT = Duration.seconds(8)

const ANTHROPIC_USAGE_URL = "https://api.anthropic.com/api/oauth/usage"
const CHATGPT_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"
const COPILOT_USAGE_URL = "https://api.github.com/copilot_internal/user"
const OPENROUTER_KEY_URL = "https://openrouter.ai/api/v1/key"

export interface ClaudeOAuthCredential {
  readonly accessToken: string
  readonly subscriptionType?: string
  /** The Anthropic account the folder is signed into, from Claude Code's own state file. */
  readonly accountID?: string
}

export interface IO {
  readonly homedir: () => string
  readonly env: () => Readonly<Record<string, string | undefined>>
  readonly whichAgy: () => string | undefined
  readonly runAgyUsage: (executable: string) => Promise<string>
  readonly readClaudeCredential: (configDir: string) => Promise<ClaudeOAuthCredential | undefined>
}

const ClaudeCredentialFile = Schema.fromJsonString(
  Schema.Struct({
    claudeAiOauth: Schema.optional(
      Schema.Struct({
        accessToken: Schema.optional(Schema.String),
        subscriptionType: Schema.optional(Schema.String),
      }),
    ),
  }),
)
const decodeClaudeCredentialFile = Schema.decodeUnknownOption(ClaudeCredentialFile)

const ClaudeStateFile = Schema.fromJsonString(
  Schema.Struct({
    oauthAccount: Schema.optional(Schema.Struct({ accountUuid: Schema.optional(Schema.String) })),
  }),
)
const decodeClaudeStateFile = Schema.decodeUnknownOption(ClaudeStateFile)

// Claude Code keeps the signed-in account in <dir>/.claude.json, or ~/.claude.json for the default ~/.claude.
async function readClaudeAccountID(configDir: string) {
  const files = [path.join(configDir, ".claude.json")]
  if (path.basename(configDir) === ".claude") files.push(path.join(path.dirname(configDir), ".claude.json"))
  for (const file of files) {
    const text = await readFile(file, "utf8").catch(() => undefined)
    const id = text ? Option.getOrUndefined(decodeClaudeStateFile(text))?.oauthAccount?.accountUuid : undefined
    if (id) return id
  }
  return undefined
}

const AnthropicBucket = Schema.Struct({
  utilization: Schema.optional(Schema.NullOr(Schema.Finite)),
  resets_at: Schema.optional(Schema.NullOr(Schema.String)),
})

const AnthropicLimitScopeTarget = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.String)),
  display_name: Schema.optional(Schema.NullOr(Schema.String)),
})

const AnthropicLimitScopeValue = Schema.Union([Schema.String, AnthropicLimitScopeTarget])

const AnthropicLimitScope = Schema.Struct({
  model: Schema.optional(Schema.NullOr(AnthropicLimitScopeValue)),
  surface: Schema.optional(Schema.NullOr(AnthropicLimitScopeValue)),
})

const AnthropicLimit = Schema.Struct({
  kind: Schema.optional(Schema.NullOr(Schema.String)),
  group: Schema.optional(Schema.NullOr(Schema.String)),
  percent: Schema.optional(Schema.NullOr(Schema.Finite)),
  percent_precise: Schema.optional(Schema.NullOr(Schema.Finite)),
  resets_at: Schema.optional(Schema.NullOr(Schema.String)),
  scope: Schema.optional(Schema.NullOr(AnthropicLimitScope)),
})

const AnthropicUsage = Schema.Struct({
  five_hour: Schema.optional(Schema.NullOr(AnthropicBucket)),
  seven_day: Schema.optional(Schema.NullOr(AnthropicBucket)),
  seven_day_opus: Schema.optional(Schema.NullOr(AnthropicBucket)),
  seven_day_sonnet: Schema.optional(Schema.NullOr(AnthropicBucket)),
  limits: Schema.optional(Schema.NullOr(Schema.Array(AnthropicLimit))),
})

const ChatGPTWindow = Schema.Struct({
  used_percent: Schema.optional(Schema.NullOr(Schema.Finite)),
  limit_window_seconds: Schema.optional(Schema.NullOr(Schema.Finite)),
  reset_at: Schema.optional(Schema.NullOr(Schema.Finite)),
})

const ChatGPTRateLimit = Schema.Struct({
  limit_reached: Schema.optional(Schema.NullOr(Schema.Boolean)),
  primary_window: Schema.optional(Schema.NullOr(ChatGPTWindow)),
  secondary_window: Schema.optional(Schema.NullOr(ChatGPTWindow)),
})

const ChatGPTUsage = Schema.Struct({
  plan_type: Schema.optional(Schema.NullOr(Schema.String)),
  rate_limit: Schema.optional(Schema.NullOr(ChatGPTRateLimit)),
  code_review_rate_limit: Schema.optional(Schema.NullOr(ChatGPTRateLimit)),
})

const AgyBucket = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  window: Schema.optional(Schema.String),
  remaining_fraction: Schema.Finite,
  reset_time: Schema.optional(Schema.String),
})

const AgyGroup = Schema.Struct({
  name: Schema.String,
  buckets: Schema.Array(AgyBucket),
})

const AgyUsage = Schema.fromJsonString(
  Schema.Struct({
    status: Schema.String,
    command: Schema.optional(
      Schema.Struct({
        data: Schema.optional(
          Schema.Struct({
            groups: Schema.Array(AgyGroup),
          }),
        ),
      }),
    ),
  }),
)
const decodeAgyUsage = Schema.decodeUnknownOption(AgyUsage)

const CopilotSnapshot = Schema.Struct({
  entitlement: Schema.optional(Schema.NullOr(Schema.Finite)),
  remaining: Schema.optional(Schema.NullOr(Schema.Finite)),
  percent_remaining: Schema.optional(Schema.NullOr(Schema.Finite)),
  unlimited: Schema.optional(Schema.NullOr(Schema.Boolean)),
})

const CopilotUsage = Schema.Struct({
  copilot_plan: Schema.optional(Schema.NullOr(Schema.String)),
  quota_reset_date: Schema.optional(Schema.NullOr(Schema.String)),
  quota_snapshots: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        premium_interactions: Schema.optional(Schema.NullOr(CopilotSnapshot)),
        chat: Schema.optional(Schema.NullOr(CopilotSnapshot)),
        completions: Schema.optional(Schema.NullOr(CopilotSnapshot)),
      }),
    ),
  ),
})

const OpenRouterUsage = Schema.Struct({
  data: Schema.Struct({
    usage: Schema.optional(Schema.NullOr(Schema.Finite)),
    limit: Schema.optional(Schema.NullOr(Schema.Finite)),
    limit_remaining: Schema.optional(Schema.NullOr(Schema.Finite)),
  }),
})

export const real: IO = {
  homedir: () => os.homedir(),
  env: () => process.env,
  whichAgy: () => process.env.OPENCODE_ANTIGRAVITY_PATH || which("agy") || undefined,
  runAgyUsage: async (executable) => {
    const { execFile } = await import("node:child_process")
    return new Promise<string>((resolve, reject) => {
      execFile(executable, ["usage", "--json"], { timeout: 8_000, maxBuffer: 1_048_576 }, (err, stdout) => {
        if (err) return reject(err)
        resolve(stdout)
      })
    })
  },
  readClaudeCredential: async (configDir) => {
    const text = await readFile(path.join(configDir, ".credentials.json"), "utf8").catch(() => undefined)
    if (!text) return undefined
    const parsed = Option.getOrUndefined(decodeClaudeCredentialFile(text))
    const oauth = parsed?.claudeAiOauth
    if (!oauth?.accessToken) return undefined
    const accountID = await readClaudeAccountID(configDir)
    return {
      accessToken: oauth.accessToken,
      ...(oauth.subscriptionType ? { subscriptionType: oauth.subscriptionType } : {}),
      ...(accountID ? { accountID } : {}),
    }
  },
}

export const make = (io: IO = real) =>
  define({
    id: "opencode.quota",
    effect: Effect.fn("QuotaPlugin")(function* (ctx) {
      const http = yield* HttpClient.HttpClient
      const environment = yield* Effect.serviceOption(Environment.Service)
      const usageLimits = yield* Effect.serviceOption(UsageLimits.Service)
      const local = !Option.isSome(environment) || environment.value.local
      const lock = Semaphore.makeUnsafe(1)
      const cache: { snapshot?: Quota.Snapshot } = {}

      const collect = Effect.fn("QuotaPlugin.collect")(function* () {
        const now = yield* Clock.currentTimeMillis
        const listed = (yield* ctx.provider.list().pipe(Effect.orDie)).data
        const seenOpenCode = new Set<string>()
        const providers = listed.filter((item) => {
          if (item.id !== "opencode" && item.id !== "opencode-go") return true
          if (seenOpenCode.size > 0) return false
          seenOpenCode.add(item.id)
          return true
        })

        const hasAntigravity = providers.some((item) => item.id === "antigravity")
        const agyExecutable = local ? io.whichAgy() : undefined

        const entries = yield* Effect.all(
          [
            ...providers.map((provider) =>
              readProviderQuota({
                ctx,
                http,
                io,
                local,
                agyExecutable,
                usageLimits: Option.getOrUndefined(usageLimits),
                providerID: provider.id,
                name: provider.id === "opencode-go" ? "OpenCode" : provider.name,
              }).pipe(
                Effect.timeoutOrElse({
                  duration: PROVIDER_TIMEOUT,
                  orElse: () =>
                    Effect.succeed(
                      errorEntry(
                        provider.id === "opencode-go" ? "opencode" : provider.id,
                        provider.id === "opencode-go" ? "OpenCode" : provider.name,
                        "Timed out reading quota",
                      ),
                    ),
                }),
              ),
            ),
            ...(!hasAntigravity && agyExecutable
              ? [
                  readAntigravity("antigravity", "Google Antigravity", io, agyExecutable).pipe(
                    Effect.map((entry) => (entry.status === "ok" ? entry : undefined)),
                    Effect.timeoutOrElse({
                      duration: PROVIDER_TIMEOUT,
                      orElse: () => Effect.succeed(undefined),
                    }),
                  ),
                ]
              : []),
          ],
          { concurrency: "unbounded" },
        )

        const ordered = entries
          .filter((entry): entry is Quota.ProviderEntry => entry !== undefined)
          .toSorted((a, b) => rankEntry(a) - rankEntry(b) || a.name.localeCompare(b.name))

        return {
          fetchedAt: now,
          providers: ordered,
        } satisfies Quota.Snapshot
      })

      const rpcHandle: { emit?: (snapshot: Quota.Snapshot) => Effect.Effect<void> } = {}

      const get = Effect.fn("QuotaPlugin.get")(function* (refresh?: boolean) {
        return yield* lock.withPermits(1)(
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis
            if (!refresh && cache.snapshot && now - cache.snapshot.fetchedAt < CACHE_TTL_MS) {
              return cache.snapshot
            }
            const next = yield* collect()
            cache.snapshot = next
            if (refresh && rpcHandle.emit) {
              yield* rpcHandle.emit(next)
            }
            return next
          }),
        )
      })

      const rpc = yield* ctx.rpc
        .register(Quota.Definition, {
          get: (input) => get(input.refresh),
        })
        .pipe(Effect.orDie)

      rpcHandle.emit = (snapshot) =>
        rpc.events
          .emit("updated", snapshot)
          .pipe(Effect.catchCause((cause) => Effect.logWarning("failed to publish quota update", { cause })))

      yield* ctx.event
        .subscribe({
          types: ["model.updated", "integration.updated", "plugin.updated"],
        })
        .pipe(
          Stream.runForEach(() =>
            Effect.sync(() => {
              cache.snapshot = undefined
            }),
          ),
          Effect.forkScoped({ startImmediately: true }),
        )
    }),
  } satisfies PluginInternal.InternalPlugin)

export const Plugin = make(real)

function rankEntry(entry: Quota.ProviderEntry) {
  if (entry.status === "ok") return 0
  if (entry.status === "error") return 1
  return 2
}

function readProviderQuota(input: {
  readonly ctx: Context
  readonly http: HttpClient.HttpClient
  readonly io: IO
  readonly local: boolean
  readonly agyExecutable: string | undefined
  readonly usageLimits: UsageLimits.Interface | undefined
  readonly providerID: string
  readonly name: string
}): Effect.Effect<Quota.ProviderEntry> {
  if (input.providerID === "claude-agent") {
    return input.local
      ? readClaudeAgent(input.ctx, input.http, input.io, input.name)
      : Effect.succeed(infoEntry(input.providerID, input.name, "Local Claude CLI unavailable on remote runtime"))
  }
  if (input.providerID === "antigravity") {
    return input.agyExecutable
      ? readAntigravity(input.providerID, input.name, input.io, input.agyExecutable)
      : Effect.succeed(infoEntry(input.providerID, input.name, "Antigravity CLI (agy) not found on PATH"))
  }
  if (input.providerID === "openai" || input.providerID === "chatgpt") {
    return readOpenAI(input.ctx, input.http, input.providerID, input.name)
  }
  if (input.providerID === "opencode" || input.providerID === "opencode-go") {
    return readOpenCode("opencode", input.name, input.usageLimits)
  }
  if (input.providerID === "github-copilot") {
    return readCopilot(input.ctx, input.http, input.providerID, input.name)
  }
  if (input.providerID === "anthropic") {
    return readAnthropicIntegration(input.ctx, input.http, input.providerID, input.name)
  }
  if (input.providerID === "openrouter") {
    return readOpenRouter(input.ctx, input.http, input.providerID, input.name)
  }
  return Effect.succeed(infoEntry(input.providerID, input.name, "Connected (metered / pay-as-you-go)"))
}

const readClaudeAgent = Effect.fn("QuotaPlugin.readClaudeAgent")(function* (
  ctx: Context,
  http: HttpClient.HttpClient,
  io: IO,
  name: string,
) {
  const conn = yield* ClaudeProvider.connection(ctx)
  if (conn.ANTHROPIC_API_KEY) {
    return infoEntry("claude-agent", name, "API key connected (metered usage)")
  }
  const configured = yield* ClaudeProvider.configDirs(ctx)
  const envDir = io.env().CLAUDE_CONFIG_DIR
  const dirs = configured.length > 0 ? configured : [envDir ? path.resolve(envDir) : path.join(io.homedir(), ".claude")]

  const read = yield* Effect.all(
    dirs.map((dir) =>
      Effect.tryPromise(() => io.readClaudeCredential(dir)).pipe(
        Effect.orElseSucceed(() => undefined),
        Effect.map((cred) => ({ dir, cred })),
      ),
    ),
    { concurrency: 4 },
  )
  // Folders signed into the same account share one set of limits; show that account once.
  const seen = new Set<string>()
  const accounts = read.filter(({ cred }) => {
    if (!cred?.accountID) return true
    if (seen.has(cred.accountID)) return false
    seen.add(cred.accountID)
    return true
  })
  const titled = accounts.length > 1

  const groups = yield* Effect.all(
    accounts.map(({ dir, cred }) =>
      Effect.gen(function* () {
        const label = claudeDirLabel(dir)
        const title = titled ? `Account · ${label}` : undefined
        if (!cred) {
          return { id: label, title, note: "No Claude OAuth credentials found", windows: [] } satisfies Quota.Group
        }
        return yield* fetchAnthropicOAuthGroup(http, {
          id: label,
          title,
          plan: cred.subscriptionType,
          token: cred.accessToken,
        })
      }),
    ),
    { concurrency: 4 },
  )

  return summarizeGroups("claude-agent", name, groups)
})

const readAnthropicIntegration = Effect.fn("QuotaPlugin.readAnthropicIntegration")(function* (
  ctx: Context,
  http: HttpClient.HttpClient,
  providerID: string,
  name: string,
) {
  const resolved = yield* activeCredential(ctx, providerID)
  if (!resolved.credential) return infoEntry(providerID, name, "Connected")
  if (resolved.credential.type !== "oauth") {
    return infoEntry(providerID, name, "API key connected (metered usage)")
  }
  const group = yield* fetchAnthropicOAuthGroup(http, {
    id: "oauth",
    token: resolved.credential.access,
  })
  return summarizeGroups(providerID, name, [group])
})

function fetchAnthropicOAuthGroup(
  http: HttpClient.HttpClient,
  input: {
    readonly id: string
    readonly title?: string
    readonly plan?: string
    readonly token: string
  },
): Effect.Effect<Quota.Group> {
  const req = HttpClientRequest.get(ANTHROPIC_USAGE_URL).pipe(
    HttpClientRequest.setHeaders({
      Authorization: `Bearer ${input.token}`,
      "anthropic-beta": "oauth-2025-04-20",
      "anthropic-version": "2023-06-01",
      "User-Agent": "claude-cli/1.0",
    }),
  )
  return http.execute(req).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(AnthropicUsage)),
    Effect.map((usage): Quota.Group => {
      const weekly =
        usage.seven_day?.utilization !== null && usage.seven_day?.utilization !== undefined
          ? usage.seven_day
          : anthropicFallbackLimitBucket(usage.limits, "weekly_all")
      const fiveHour =
        usage.five_hour?.utilization !== null && usage.five_hour?.utilization !== undefined
          ? usage.five_hour
          : weekly?.utilization !== null && weekly?.utilization !== undefined
            ? { utilization: 0, resets_at: null }
            : undefined
      const baseWindows = [
        anthropicWindow("5h", "5-hour", FIVE_HOURS_MS, fiveHour),
        anthropicWindow("7d", "Weekly", WEEK_MS, weekly),
        anthropicWindow("7d-opus", "Weekly (Opus)", WEEK_MS, usage.seven_day_opus),
        anthropicWindow("7d-sonnet", "Weekly (Sonnet)", WEEK_MS, usage.seven_day_sonnet),
      ].filter((item): item is Quota.Window => item !== undefined)
      const windows = [...baseWindows, ...anthropicScopedWindows(usage.limits, baseWindows)]
      return {
        id: input.id,
        ...(input.title ? { title: input.title } : {}),
        ...(input.plan ? { plan: input.plan } : {}),
        ...(windows.length === 0 ? { note: "No active usage windows reported" } : {}),
        windows,
      }
    }),
    Effect.catch((cause) =>
      Effect.succeed({
        id: input.id,
        ...(input.title ? { title: input.title } : {}),
        ...(input.plan ? { plan: input.plan } : {}),
        error: describeCause(cause, "Could not load Anthropic quota"),
        windows: [],
      } satisfies Quota.Group),
    ),
  )
}

function anthropicFallbackLimitBucket(
  limits: readonly (typeof AnthropicLimit.Type)[] | null | undefined,
  kind: string,
): typeof AnthropicBucket.Type | undefined {
  const match = limits?.find((limit) => limit.kind?.toLowerCase() === kind && !limit.scope)
  if (!match) return undefined
  const utilization = match.percent ?? match.percent_precise
  if (utilization === null || utilization === undefined) return undefined
  return { utilization, resets_at: match.resets_at }
}

function anthropicScopedWindows(
  limits: readonly (typeof AnthropicLimit.Type)[] | null | undefined,
  existing: readonly Quota.Window[],
): Quota.Window[] {
  if (!limits || limits.length === 0) return []
  const seen = new Set(existing.map((window) => window.label.toLowerCase()))
  const windows: Quota.Window[] = []
  for (const limit of limits) {
    const scopeName = anthropicScopeName(limit.scope)
    if (!scopeName) continue
    const utilization = limit.percent ?? limit.percent_precise
    if (utilization === null || utilization === undefined) continue
    const { idPrefix, labelPrefix, periodMs } = anthropicLimitPeriod(limit.group, limit.kind)
    const label = labelPrefix ? `${labelPrefix} (${scopeName})` : scopeName
    const key = label.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const slug = scopeName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
    const window = anthropicWindow(`${idPrefix}-${slug || "scoped"}`, label, periodMs, {
      utilization,
      resets_at: limit.resets_at,
    })
    if (window) windows.push(window)
  }
  return windows
}

function anthropicScopeTargetName(target: typeof AnthropicLimitScopeValue.Type | null | undefined): string | undefined {
  if (!target) return undefined
  if (typeof target === "string") return target.trim() || undefined
  return target.display_name?.trim() || target.id?.trim() || undefined
}

function anthropicScopeName(scope: typeof AnthropicLimitScope.Type | null | undefined): string | undefined {
  if (!scope) return undefined
  const parts = [anthropicScopeTargetName(scope.model), anthropicScopeTargetName(scope.surface)].filter(
    (part): part is string => part !== undefined,
  )
  return parts.length > 0 ? parts.join(" · ") : undefined
}

function anthropicLimitPeriod(group: string | null | undefined, kind: string | null | undefined) {
  const g = group?.toLowerCase()
  const k = kind?.toLowerCase()
  if (g === "weekly" || k?.startsWith("weekly")) {
    return { idPrefix: "7d", labelPrefix: "Weekly", periodMs: WEEK_MS }
  }
  if (g === "five_hour" || g === "5h" || k?.startsWith("five_hour")) {
    return { idPrefix: "5h", labelPrefix: "5-hour", periodMs: FIVE_HOURS_MS }
  }
  return { idPrefix: "scoped", labelPrefix: undefined, periodMs: undefined }
}

function anthropicWindow(
  id: string,
  label: string,
  periodMs: number | undefined,
  bucket: typeof AnthropicBucket.Type | null | undefined,
): Quota.Window | undefined {
  if (!bucket || bucket.utilization === null || bucket.utilization === undefined) return undefined
  const used = clampPercent(bucket.utilization)
  const left = Math.max(0, 100 - used)
  const resetsAt = parseIsoMillis(bucket.resets_at)
  return {
    id,
    label,
    usedPercent: used,
    remainingText: `${left}% left`,
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    ...(periodMs !== undefined ? { periodMs } : {}),
    limited: used >= 100,
  }
}

const readOpenAI = Effect.fn("QuotaPlugin.readOpenAI")(function* (
  ctx: Context,
  http: HttpClient.HttpClient,
  providerID: string,
  name: string,
) {
  const resolved = yield* activeCredential(ctx, providerID)
  if (!resolved.credential) return infoEntry(providerID, name, "Connected (environment credential)")
  if (resolved.credential.type !== "oauth") {
    return infoEntry(providerID, name, "API key connected (metered usage)")
  }
  const accountID = resolved.credential.metadata?.accountID
  const req = HttpClientRequest.get(CHATGPT_USAGE_URL).pipe(
    HttpClientRequest.setHeaders({
      Authorization: `Bearer ${resolved.credential.access}`,
      originator: "opencode",
      "User-Agent": "opencode",
      ...(typeof accountID === "string" && accountID !== "" ? { "chatgpt-account-id": accountID } : {}),
    }),
  )
  return yield* http.execute(req).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(ChatGPTUsage)),
    Effect.map((data): Quota.ProviderEntry => {
      const mainWindows = chatgptWindows(data.rate_limit)
      const reviewWindows = chatgptWindows(data.code_review_rate_limit, "Code review")
      const windows = [...mainWindows, ...reviewWindows]
      const plan = typeof data.plan_type === "string" && data.plan_type !== "" ? data.plan_type : undefined
      return summarizeGroups(providerID, name, [
        {
          id: "chatgpt",
          title: "ChatGPT / Codex",
          ...(plan ? { plan } : {}),
          ...(windows.length === 0 ? { note: "Subscription active (no window counters reported)" } : {}),
          windows,
        },
      ])
    }),
    Effect.catch((cause) =>
      Effect.succeed(errorEntry(providerID, name, describeCause(cause, "Could not load ChatGPT quota"))),
    ),
  )
})

function chatgptWindows(
  limit: typeof ChatGPTRateLimit.Type | null | undefined,
  prefix?: string,
): readonly Quota.Window[] {
  if (!limit) return []
  const reached = limit.limit_reached === true
  return [
    chatgptWindow(
      prefix ? `${prefix}-primary` : "primary",
      limit.primary_window,
      "5-hour",
      FIVE_HOURS_MS,
      reached,
      prefix,
    ),
    chatgptWindow(
      prefix ? `${prefix}-secondary` : "secondary",
      limit.secondary_window,
      "Weekly",
      WEEK_MS,
      reached,
      prefix,
    ),
  ].filter((item): item is Quota.Window => item !== undefined)
}

function chatgptWindow(
  id: string,
  win: typeof ChatGPTWindow.Type | null | undefined,
  fallbackLabel: string,
  fallbackPeriodMs: number,
  parentReached: boolean,
  prefix?: string,
): Quota.Window | undefined {
  if (!win || win.used_percent === null || win.used_percent === undefined) return undefined
  const used = clampPercent(win.used_percent)
  const left = Math.max(0, 100 - used)
  const baseLabel = durationWindowLabel(win.limit_window_seconds, fallbackLabel)
  const label = prefix ? `${prefix} · ${baseLabel}` : baseLabel
  const resetsAt = parseEpochMillis(win.reset_at)
  const seconds = win.limit_window_seconds
  return {
    id,
    label,
    usedPercent: used,
    remainingText: `${left}% left`,
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    periodMs: typeof seconds === "number" && seconds > 0 ? seconds * 1000 : fallbackPeriodMs,
    limited: used >= 100 || (parentReached && used >= 99),
  }
}

function readAntigravity(
  providerID: string,
  name: string,
  io: IO,
  executable: string,
): Effect.Effect<Quota.ProviderEntry> {
  return Effect.tryPromise(() => io.runAgyUsage(executable)).pipe(
    Effect.map((stdout): Quota.ProviderEntry => {
      const parsed = Option.getOrUndefined(decodeAgyUsage(stdout.trim()))
      const groups = parsed?.command?.data?.groups
      if (!parsed || parsed.status !== "SUCCESS" || !groups || groups.length === 0) {
        return infoEntry(providerID, name, "Antigravity CLI signed out or returned no quota groups")
      }
      const mapped = groups.map((group): Quota.Group => {
        const sorted = group.buckets.toSorted((a, b) => agyWindowOrder(a.window) - agyWindowOrder(b.window))
        const windows = sorted.map((bucket): Quota.Window => {
          const remaining = clampPercent(bucket.remaining_fraction * 100)
          const used = Math.max(0, 100 - remaining)
          const resetsAt = parseIsoMillis(bucket.reset_time)
          return {
            id: bucket.id,
            label: agyWindowLabel(bucket.window, bucket.name),
            usedPercent: used,
            remainingText: `${remaining}% left`,
            ...(resetsAt !== undefined ? { resetsAt } : {}),
            ...(bucket.window === "5h"
              ? { periodMs: FIVE_HOURS_MS }
              : bucket.window === "weekly"
                ? { periodMs: WEEK_MS }
                : {}),
            limited: remaining <= 0,
          }
        })
        return {
          id: group.name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
          title: group.name,
          windows,
        }
      })
      return summarizeGroups(providerID, name, mapped)
    }),
    Effect.catch((cause) =>
      Effect.succeed(errorEntry(providerID, name, describeCause(cause, "Could not run agy usage"))),
    ),
  )
}

const readOpenCode = Effect.fn("QuotaPlugin.readOpenCode")(function* (
  providerID: string,
  name: string,
  usageLimits: UsageLimits.Interface | undefined,
) {
  if (!usageLimits) {
    return infoEntry(providerID, name, "Usage limits service unavailable")
  }
  const result = yield* usageLimits.get().pipe(
    Effect.map((info) => ({ ok: true as const, info })),
    Effect.catch((error) => Effect.succeed({ ok: false as const, message: error.message })),
  )
  if (!result.ok) {
    return errorEntry(providerID, name, result.message)
  }
  const info = result.info
  if (!info) {
    return infoEntry(providerID, name, "Free tier active (connect OpenCode Console for Go & workspace budgets)")
  }
  const groups: Quota.Group[] = []
  if (info.go) {
    const go = info.go
    const rows = [
      { id: "rolling", label: "5-hour", meter: go.rolling, periodMs: FIVE_HOURS_MS },
      { id: "weekly", label: "Weekly", meter: go.weekly, periodMs: WEEK_MS },
      { id: "monthly", label: "Monthly", meter: go.monthly, periodMs: monthBeforeMs(go.monthly.resetsAt) },
    ]
    groups.push({
      id: "go",
      title: "OpenCode Go",
      plan: "Go",
      windows: rows.map((row) => {
        const used = clampPercent(row.meter.percent)
        const left = Math.max(0, 100 - used)
        return {
          id: row.id,
          label: row.label,
          usedPercent: used,
          remainingText: `${left}% left`,
          resetsAt: row.meter.resetsAt,
          periodMs: row.periodMs,
          limited: row.meter.limited,
        }
      }),
    })
  }
  if (info.budgets.length > 0) {
    groups.push({
      id: "console",
      title: info.workspace.name ? `Console · ${info.workspace.name}` : "OpenCode Console",
      windows: info.budgets.map((budget) => {
        const used = budget.limit > 0 ? clampPercent((budget.spent / budget.limit) * 100) : 100
        const left = Math.max(0, budget.limit - budget.spent)
        return {
          id: budget.id,
          label: budget.coverage === "all" ? "All spend" : "Model budget",
          usedPercent: used,
          remainingText: `${formatUsd(left)} left of ${formatUsd(budget.limit)}`,
          detailText: `${formatUsd(budget.spent)} spent`,
          resetsAt: budget.resetsAt,
          limited: budget.spent >= budget.limit,
        }
      }),
    })
  }
  if (groups.length === 0) {
    return infoEntry(
      providerID,
      name,
      info.workspace.name ? `Console (${info.workspace.name}) · credit balance only` : "Console · credit balance only",
    )
  }
  return summarizeGroups(providerID, name, groups)
})

const readCopilot = Effect.fn("QuotaPlugin.readCopilot")(function* (
  ctx: Context,
  http: HttpClient.HttpClient,
  providerID: string,
  name: string,
) {
  const resolved = yield* activeCredential(ctx, providerID)
  if (resolved.credential?.type !== "oauth") {
    return infoEntry(providerID, name, "Connected")
  }
  const req = HttpClientRequest.get(COPILOT_USAGE_URL).pipe(
    HttpClientRequest.setHeaders({
      Authorization: `token ${resolved.credential.access}`,
      Accept: "application/json",
      "Editor-Version": "vscode/1.96.0",
      "User-Agent": "GitHubCopilotChat/0.24.0",
    }),
  )
  return yield* http.execute(req).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(CopilotUsage)),
    Effect.map((data): Quota.ProviderEntry => {
      const resetsAt = parseIsoMillis(data.quota_reset_date)
      const snapshots = data.quota_snapshots
      const windows = [
        copilotWindow("premium", "Premium requests", snapshots?.premium_interactions, resetsAt),
        copilotWindow("chat", "Chat", snapshots?.chat, resetsAt),
        copilotWindow("completions", "Completions", snapshots?.completions, resetsAt),
      ].filter((item): item is Quota.Window => item !== undefined)
      const plan = typeof data.copilot_plan === "string" && data.copilot_plan !== "" ? data.copilot_plan : undefined
      return summarizeGroups(providerID, name, [
        {
          id: "copilot",
          ...(plan ? { plan } : {}),
          ...(windows.length === 0 ? { note: "Unlimited plan" } : {}),
          windows,
        },
      ])
    }),
    Effect.catch((cause) =>
      Effect.succeed(errorEntry(providerID, name, describeCause(cause, "Could not load GitHub Copilot quota"))),
    ),
  )
})

function copilotWindow(
  id: string,
  label: string,
  snap: typeof CopilotSnapshot.Type | null | undefined,
  resetsAt: number | undefined,
): Quota.Window | undefined {
  if (!snap || snap.unlimited === true) return undefined
  if (snap.percent_remaining === null || snap.percent_remaining === undefined) return undefined
  const left = clampPercent(snap.percent_remaining)
  const used = Math.max(0, 100 - left)
  const counts =
    typeof snap.remaining === "number" && typeof snap.entitlement === "number"
      ? `${Math.max(0, Math.round(snap.remaining))} / ${Math.round(snap.entitlement)} left`
      : `${left}% left`
  return {
    id,
    label,
    usedPercent: used,
    remainingText: counts,
    ...(resetsAt !== undefined ? { resetsAt, periodMs: monthBeforeMs(resetsAt) } : {}),
    limited: left <= 0,
  }
}

const readOpenRouter = Effect.fn("QuotaPlugin.readOpenRouter")(function* (
  ctx: Context,
  http: HttpClient.HttpClient,
  providerID: string,
  name: string,
) {
  const resolved = yield* activeCredential(ctx, providerID)
  if (resolved.credential?.type !== "key") {
    return infoEntry(providerID, name, "Connected")
  }
  const req = HttpClientRequest.get(OPENROUTER_KEY_URL).pipe(
    HttpClientRequest.setHeaders({
      Authorization: `Bearer ${resolved.credential.key}`,
    }),
  )
  return yield* http.execute(req).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(OpenRouterUsage)),
    Effect.map((body): Quota.ProviderEntry => {
      const limit = body.data.limit
      const remaining = body.data.limit_remaining
      const spent = body.data.usage ?? 0
      if (typeof limit !== "number" || limit <= 0 || typeof remaining !== "number") {
        return infoEntry(providerID, name, `${formatUsd(spent)} used (no credit limit set)`)
      }
      const used = clampPercent(((limit - remaining) / limit) * 100)
      return summarizeGroups(providerID, name, [
        {
          id: "credits",
          title: "Key credit limit",
          windows: [
            {
              id: "limit",
              label: "Credit cap",
              usedPercent: used,
              remainingText: `${formatUsd(Math.max(0, remaining))} left of ${formatUsd(limit)}`,
              detailText: `${formatUsd(spent)} used`,
              limited: remaining <= 0,
            },
          ],
        },
      ])
    }),
    Effect.catch((cause) =>
      Effect.succeed(errorEntry(providerID, name, describeCause(cause, "Could not load OpenRouter credits"))),
    ),
  )
})

function summarizeGroups(providerID: string, name: string, groups: readonly Quota.Group[]): Quota.ProviderEntry {
  const hasWindows = groups.some((group) => group.windows.length > 0)
  const hasError = groups.some((group) => group.error !== undefined)
  const status: Quota.Status = hasWindows ? "ok" : hasError ? "error" : "info"
  return {
    providerID,
    name,
    status,
    groups: [...groups],
  }
}

function infoEntry(providerID: string, name: string, note: string): Quota.ProviderEntry {
  return {
    providerID,
    name,
    status: "info",
    groups: [{ id: "info", note, windows: [] }],
  }
}

function errorEntry(providerID: string, name: string, error: string): Quota.ProviderEntry {
  return {
    providerID,
    name,
    status: "error",
    groups: [{ id: "error", error, windows: [] }],
  }
}

function claudeDirLabel(dir: string) {
  const base = path.basename(dir)
  if (base === ".claude") return "default"
  if (base.startsWith(".claude-")) return base.slice(".claude-".length)
  return base
}

function agyWindowOrder(win: string | undefined) {
  if (win === "5h") return 0
  if (win === "weekly") return 1
  return 2
}

function agyWindowLabel(win: string | undefined, fallback: string) {
  if (win === "5h") return "5-hour"
  if (win === "weekly") return "Weekly"
  return fallback
}

function durationWindowLabel(seconds: number | null | undefined, fallback: string) {
  if (typeof seconds !== "number" || seconds <= 0) return fallback
  const hours = Math.round(seconds / 3600)
  if (hours === 5) return "5-hour"
  if (hours === 24) return "Daily"
  if (hours === 168) return "Weekly"
  if (hours >= 24 && hours % 24 === 0) return `${hours / 24}-day`
  return `${hours}-hour`
}

const FIVE_HOURS_MS = 5 * 3_600_000
const WEEK_MS = 7 * 86_400_000

/** Length of the calendar month that ends at `resetsAt`, for allowances that reset monthly. */
function monthBeforeMs(resetsAt: number) {
  const start = new Date(resetsAt)
  start.setUTCMonth(start.getUTCMonth() - 1)
  return resetsAt - start.getTime()
}

function clampPercent(value: number) {
  if (!Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, Math.round(value)))
}

function parseIsoMillis(value: string | null | undefined) {
  if (!value) return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

function parseEpochMillis(value: number | null | undefined) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined
  return value < 100_000_000_000 ? Math.round(value * 1000) : Math.round(value)
}

function formatUsd(value: number) {
  return `$${value.toFixed(value >= 100 && Number.isInteger(value) ? 0 : 2)}`
}

function describeCause(cause: unknown, fallback: string) {
  if (cause instanceof Error && cause.message) {
    return cause.message.slice(0, 180)
  }
  return fallback
}
