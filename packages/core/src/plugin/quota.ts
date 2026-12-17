export * as QuotaPlugin from "./quota.js"

import { define, type Context } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Quota } from "@opencode/schema/quota"
import { Clock, Duration, Effect, Option, Schema, Semaphore, Stream } from "effect"
import { eq, sql } from "drizzle-orm"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { appendFile, mkdir, readFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Credential } from "../credential.js"
import { CredentialTable } from "../credential/sql.js"
import { Database } from "../database/database.js"
import { Environment } from "../environment/index.js"
import { SessionMessageTable, SessionTable } from "../session/sql.js"
import { UsageLimits } from "../usage-limits.js"
import { which } from "../util/which.js"
import type { PluginInternal } from "./internal.js"
import { ClaudeProvider } from "./provider/claude-agent/provider.js"
import { activeCredential } from "./provider/credential-settings.js"
import { GOOGLE_MESSAGE_HEADER } from "./provider/google-ai-plan.js"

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

export interface GoogleAIPlanUsage {
  readonly month: {
    readonly requests: number
    readonly tokens: number
    readonly models: readonly { readonly modelID: string; readonly requests: number }[]
  }
  readonly day: { readonly requests: number; readonly tokens: number }
}

export interface IO {
  readonly homedir: () => string
  readonly env: () => Readonly<Record<string, string | undefined>>
  readonly whichAgy: () => string | undefined
  readonly runAgyUsage: (executable: string) => Promise<string>
  readonly readClaudeCredential: (configDir: string) => Promise<ClaudeOAuthCredential | undefined>
  /** OpenCode's own record of Google AI plan calls; by default read from the session database when it is present. */
  readonly readGoogleAIPlanUsage?: (now: number) => Effect.Effect<GoogleAIPlanUsage | undefined>
  /** When the stored credential was created, i.e. the sign-in time; by default read from the credential table. */
  readonly readCredentialCreatedAt?: (credentialID: string) => Effect.Effect<number | undefined>
  /** Records a session moved off the Google AI plan; by default appended to the Gemini failover JSONL ledger. */
  readonly appendFailoverRow?: (row: GoogleFailoverRow) => Promise<void>
}

/** One session moved from the Google AI plan to Antigravity, in the shape of the gemini-failover plugin's ledger rows. */
export interface GoogleFailoverRow {
  readonly ts: string
  readonly from: string
  readonly to: string
  readonly reason: "plan-limit"
  readonly resets_at: number | null
  readonly session_id: string
  readonly agent: string
  readonly source: "session-retry"
  readonly limit_source: string
  readonly google_message: string | null
}

// The ledger the gemini-failover plugin writes for subagent spawns, or the file OPENCODE_GEMINI_FAILOVER_LEDGER names.
// The default directory is not created: where it is missing the append fails and is only logged.
async function appendFailoverLedger(row: GoogleFailoverRow) {
  const configured = process.env.OPENCODE_GEMINI_FAILOVER_LEDGER
  const file = configured || path.join(os.homedir(), ".local", "state", "cccb", "ledgers", "gemini_failover.jsonl")
  if (configured) await mkdir(path.dirname(file), { recursive: true })
  await appendFile(file, `${JSON.stringify(row)}\n`, "utf8")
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
      const database = Option.getOrUndefined(yield* Effect.serviceOption(Database.Service))
      const credentials = Option.getOrUndefined(yield* Effect.serviceOption(Credential.Service))
      const local = !Option.isSome(environment) || environment.value.local
      const lock = Semaphore.makeUnsafe(1)
      const cache: { snapshot?: Quota.Snapshot } = {}
      const scope = yield* Effect.scope
      const google: GoogleAIPlanSources = {
        storage: ctx.storage,
        credentials,
        usage: io.readGoogleAIPlanUsage ?? (database ? (now) => readGoogleAIPlanUsageFromDb(database, now) : undefined),
        createdAt:
          io.readCredentialCreatedAt ?? (database ? (id) => readCredentialCreatedAtFromDb(database, id) : undefined),
        burst: {},
        streak: {},
      }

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
                google,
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

      // Google has no usage meter for the plan, so the plan's limits are learned from its own responses. Registered
      // after GoogleAIPlanPlugin's hook, so this sees its rewritten responses as well as raw Google errors.
      const refreshAndEmit = Effect.suspend(() => {
        cache.snapshot = undefined
        return get(true)
      }).pipe(
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Effect.logWarning("failed to refresh quota after a Google AI plan response", { cause }),
        ),
        Effect.forkIn(scope),
        Effect.asVoid,
      )
      yield* ctx.session.hook(
        "http.response",
        (event) =>
          observeGoogleAIPlanResponse(google, {
            status: event.response.status,
            response: event.response,
            modelID: event.model.id,
          }).pipe(
            Effect.flatMap((changed) => {
              cache.snapshot = undefined
              return changed ? refreshAndEmit : Effect.void
            }),
            Effect.catchCause((cause) => Effect.logWarning("failed to observe Google AI plan response", { cause })),
          ),
        { providerID: GOOGLE_AI_PLAN_ID },
      )
      // A running session doesn't pass the spawn-time failover, so while the plan's limit is up its retry moves it to
      // the same model and variant on Antigravity instead of retrying the plan until the limit lifts.
      yield* ctx.session.hook(
        "retry",
        (event) =>
          failoverGoogleAIPlanSession(ctx, google, event, io.appendFailoverRow ?? appendFailoverLedger).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("failed to move a session off the Google AI plan", { cause }),
            ),
          ),
        { providerID: GOOGLE_AI_PLAN_ID },
      )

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
  readonly google: GoogleAIPlanSources
  readonly providerID: string
  readonly name: string
}): Effect.Effect<Quota.ProviderEntry> {
  if (input.providerID === GOOGLE_AI_PLAN_ID) {
    return readGoogleAIPlan(input.ctx, input.google, input.providerID, input.name)
  }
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

const GOOGLE_AI_PLAN_ID = "google-ai-plan"
const GOOGLE_AI_PLAN_STATE_KEY = "quota.google-ai-plan.state"
const DAY_MS = 86_400_000
// Google signs plan connections out after 7 days, so the user has to sign in again on that schedule.
const GOOGLE_RECONNECT_MS = 7 * DAY_MS
const GOOGLE_BURST_DEFAULT_SECONDS = 15
const GOOGLE_BURST_MAX_SECONDS = 120
// 2026-12-16: the plan answered every request with a 429 for over 15 minutes, worded as neither a daily nor a
// per-minute limit. Only 429s for this long, with no success between, is treated as the plan's limit.
export const GOOGLE_SUSTAINED_MS = 3 * 60_000
// How long a plan limit holds at least, when Google gives no longer wait. The next success clears it sooner; when it ends, the next request probes the plan again, and a still
// spent allowance is recognized from that one 429 and the session fails over at once.
export const GOOGLE_SUSTAINED_HOLD_MS = 30 * 60_000
// A pause longer than this between 429s starts a new streak.
const GOOGLE_STREAK_GAP_MS = 5 * 60_000
const FALLBACK_PROVIDER_ID = "antigravity"

interface GoogleAIPlanSources {
  readonly storage: Context["storage"]
  readonly credentials: Credential.Interface | undefined
  readonly usage: ((now: number) => Effect.Effect<GoogleAIPlanUsage | undefined>) | undefined
  readonly createdAt: ((credentialID: string) => Effect.Effect<number | undefined>) | undefined
  /** The 1-minute burst limit lasts seconds, so it is kept in memory only. */
  readonly burst: { until?: number }
  /** The run of 429s since the last success: when it started and when the last one came. */
  readonly streak: { firstAt?: number; lastAt?: number }
}

const GoogleLimitHit = Schema.Struct({
  limitedAt: Schema.Finite,
  resetsAt: Schema.optional(Schema.Finite),
  modelID: Schema.optional(Schema.String),
  /** Google's own message, before GoogleAIPlanPlugin's rewrite, up to 300 characters. */
  message: Schema.optional(Schema.String),
  /** "sustained-429" when inferred from a run of 429s rather than read from Google's wording. */
  source: Schema.optional(Schema.String),
  monthRequests: Schema.Finite,
  monthTokens: Schema.Finite,
  dayRequests: Schema.Finite,
  dayTokens: Schema.Finite,
})
type GoogleLimitHit = typeof GoogleLimitHit.Type

const GoogleAIPlanState = Schema.Struct({
  activeLimit: Schema.optional(GoogleLimitHit),
  lastLimitHit: Schema.optional(GoogleLimitHit),
})
type GoogleAIPlanState = typeof GoogleAIPlanState.Type
const decodeGoogleAIPlanState = Schema.decodeUnknownOption(GoogleAIPlanState)

const GoogleErrorBody = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.Union([Schema.String, Schema.Struct({ message: Schema.optional(Schema.String) })]),
  }),
)
const decodeGoogleErrorBody = Schema.decodeUnknownOption(GoogleErrorBody)

const GOOGLE_MODEL_NAMES: Readonly<Record<string, string>> = {
  "gemini-4-neon": "Neon",
  "gemini-4-hydrogen": "Hydrogen",
  "gemini-4-carbon": "Carbon",
  "gemini-3.5-flash-lite": "Flash-Lite",
  "gemini-flash-lite-latest": "Flash-Lite",
}

export function googleModelName(modelID: string) {
  return GOOGLE_MODEL_NAMES[modelID] ?? modelID.replace(/^gemini-/, "")
}

const readGoogleAIPlanState = (storage: Context["storage"]) =>
  storage
    .get(GOOGLE_AI_PLAN_STATE_KEY)
    .pipe(Effect.map((value): GoogleAIPlanState => Option.getOrUndefined(decodeGoogleAIPlanState(value)) ?? {}))

const writeGoogleAIPlanState = (storage: Context["storage"], state: GoogleAIPlanState) =>
  storage.set(GOOGLE_AI_PLAN_STATE_KEY, JSON.parse(JSON.stringify(state)) as Schema.Json)

const readGoogleAIPlanUsageSafe = (google: GoogleAIPlanSources, now: number) =>
  google.usage
    ? google
        .usage(now)
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("failed to read Google AI plan usage", { cause }).pipe(Effect.as(undefined)),
          ),
        )
    : Effect.succeed(undefined)

const readGoogleAIPlan = Effect.fn("QuotaPlugin.readGoogleAIPlan")(function* (
  ctx: Context,
  google: GoogleAIPlanSources,
  providerID: string,
  name: string,
) {
  const now = yield* Clock.currentTimeMillis
  // The stored credential, never resolved: a quota poll must not refresh the OAuth token.
  const connection = yield* ctx.integration.connection
    .active(GOOGLE_AI_PLAN_ID)
    .pipe(Effect.orElseSucceed(() => undefined))
  const credentialID = connection?.type === "credential" ? connection.id : undefined
  const stored =
    credentialID && google.credentials
      ? yield* google.credentials.get(Credential.ID.make(credentialID)).pipe(Effect.orElseSucceed(() => undefined))
      : undefined
  const metadata = stored?.value.type === "oauth" ? stored.value.metadata : undefined
  const email =
    (typeof metadata?.email === "string" && metadata.email !== "" ? metadata.email : undefined) ??
    (connection?.type === "credential" && connection.label !== "" ? connection.label : undefined)
  const createdAt =
    credentialID && google.createdAt
      ? yield* google.createdAt(credentialID).pipe(Effect.orElseSucceed(() => undefined))
      : undefined
  const usage = yield* readGoogleAIPlanUsageSafe(google, now)
  const state = yield* readGoogleAIPlanState(google.storage).pipe(Effect.orElseSucceed((): GoogleAIPlanState => ({})))
  return googleAIPlanEntry({
    providerID,
    name,
    now,
    email,
    createdAt,
    usage,
    state,
    burstUntil: google.burst.until,
  })
})

export function googleAIPlanEntry(input: {
  readonly providerID: string
  readonly name: string
  readonly now: number
  readonly email?: string
  readonly createdAt?: number
  readonly usage?: GoogleAIPlanUsage
  readonly state: GoogleAIPlanState
  readonly burstUntil?: number
}): Quota.ProviderEntry {
  const windows: Quota.Window[] = []
  const active = input.state.activeLimit
  if (active && (active.resetsAt === undefined || active.resetsAt > input.now)) {
    windows.push({
      id: "plan-limit",
      label: "Plan allowance",
      usedPercent: 100,
      remainingText: "Limit reached",
      detailText: `Hit at ${formatCount(active.monthRequests)} req · ${formatCount(active.monthTokens)} tok (30d)${
        active.modelID ? ` on ${googleModelName(active.modelID)}` : ""
      }`,
      ...(active.resetsAt !== undefined ? { resetsAt: active.resetsAt } : {}),
      limited: true,
    })
  }
  if (input.burstUntil !== undefined && input.burstUntil > input.now) {
    windows.push({
      id: "burst",
      label: "1-min burst",
      usedPercent: 100,
      remainingText: "Rate limited",
      resetsAt: input.burstUntil,
      periodMs: 60_000,
      limited: true,
    })
  }
  const lines: string[] = []
  if (input.usage) lines.push(googleUsageLine(input.usage))
  lines.push(
    input.createdAt === undefined
      ? "No Google usage meter yet"
      : `No Google usage meter yet · ${googleReconnectText(input.createdAt, input.now)}`,
  )
  const last = input.state.lastLimitHit
  if (last) {
    lines.push(
      `Last limit hit: ${formatCount(last.monthRequests)} req · ${formatCount(last.monthTokens)} tok in 30d${
        last.modelID ? ` on ${googleModelName(last.modelID)}` : ""
      }`,
    )
  }
  if (active && (active.resetsAt === undefined || active.resetsAt > input.now) && active.message) {
    const why = active.source === GOOGLE_SUSTAINED_SOURCE ? "Only 429s for 3m+" : "Limit hit"
    lines.push(`${why} · Google said: ${active.message}`)
  }
  return summarizeGroups(input.providerID, input.name, [
    {
      id: "ultra",
      title: input.email ?? "Google AI Ultra",
      plan: "Ultra",
      note: lines.join("\n"),
      windows,
    },
  ])
}

function googleUsageLine(usage: GoogleAIPlanUsage) {
  if (usage.month.requests <= 0) return "No OpenCode usage recorded yet (30d)"
  const models = usage.month.models
    .filter((model) => model.requests > 0)
    .map((model) => `${googleModelName(model.modelID)} ${model.requests}`)
  const breakdown = models.length > 0 ? ` (${models.join(" · ")})` : ""
  return `30d: ${formatCount(usage.month.requests)} req · ${formatCount(usage.month.tokens)} tok${breakdown} · 24h: ${formatCount(
    usage.day.requests,
  )} req · ${formatCount(usage.day.tokens)} tok`
}

function googleReconnectText(createdAt: number, now: number) {
  const left = createdAt + GOOGLE_RECONNECT_MS - now
  if (left <= 0) return "Sign-in may have expired - reconnect with Google"
  return `Reconnect in ${formatRemaining(left)}`
}

function formatRemaining(ms: number) {
  const minutes = Math.max(1, Math.floor(ms / 60_000))
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const mins = minutes % 60
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${mins}m`
  return `${mins}m`
}

export function formatCount(value: number) {
  const n = Math.max(0, Math.round(value))
  if (n < 1_000) return String(n)
  if (n < 10_000) return `${trimDecimal(n / 1_000)}k`
  if (n < 1_000_000) return `${Math.round(n / 1_000)}k`
  if (n < 10_000_000) return `${trimDecimal(n / 1_000_000)}M`
  return `${Math.round(n / 1_000_000)}M`
}

function trimDecimal(value: number) {
  return value.toFixed(1).replace(/\.0$/, "")
}

// Classifies a Google AI plan response, raw or as rewritten by GoogleAIPlanPlugin, and records what it says about the
// plan's limits. Returns true when the change should reach open Quota views right away.
const observeGoogleAIPlanResponse = Effect.fn("QuotaPlugin.observeGoogleAIPlanResponse")(function* (
  google: GoogleAIPlanSources,
  input: { readonly status: number; readonly response: Response; readonly modelID: string },
) {
  const now = yield* Clock.currentTimeMillis
  if (input.status >= 200 && input.status < 300) {
    const hadBurst = google.burst.until !== undefined
    google.burst.until = undefined
    google.streak.firstAt = undefined
    google.streak.lastAt = undefined
    const state = yield* readGoogleAIPlanState(google.storage)
    const active = state.activeLimit
    const clears =
      active !== undefined &&
      (active.resetsAt === undefined || active.modelID === undefined || active.modelID === input.modelID)
    if (clears) {
      yield* writeGoogleAIPlanState(google.storage, { lastLimitHit: state.lastLimitHit ?? active })
    }
    return hadBurst || clears
  }
  if (input.status !== 402 && input.status !== 429) return false
  // Clone so the session still reads the body.
  const text = yield* Effect.promise(() =>
    input.response
      .clone()
      .text()
      .catch(() => ""),
  )
  const message = googleErrorMessage(text)
  // GoogleAIPlanPlugin's rewrite carries Google's own words in a header; a raw Google error has them in the body.
  const original = googleOriginalMessage(input.response.headers.get(GOOGLE_MESSAGE_HEADER)) ?? message
  const wait =
    googleRetryAfterSeconds(input.response.headers.get("retry-after"), now) ||
    googleMessageWaitSeconds(message) ||
    googleMessageWaitSeconds(original)
  // Classify Google's own words: GoogleAIPlanPlugin rewrites any limit it doesn't recognize to neutral copy.
  const kind = classifyGoogleAIPlanError(input.status, original, wait)
  const record = (resetsAt: number | undefined, source?: string) =>
    Effect.gen(function* () {
      const usage = yield* readGoogleAIPlanUsageSafe(google, now)
      const hit: GoogleLimitHit = {
        limitedAt: now,
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        // A spent allowance covers the whole plan, so it limits every model, not just the one that hit it.
        ...(input.modelID && !GOOGLE_ALLOWANCE_PATTERN.test(original) ? { modelID: input.modelID } : {}),
        ...(original ? { message: original.slice(0, 300) } : {}),
        ...(source ? { source } : {}),
        monthRequests: usage?.month.requests ?? 0,
        monthTokens: usage?.month.tokens ?? 0,
        dayRequests: usage?.day.requests ?? 0,
        dayTokens: usage?.day.tokens ?? 0,
      }
      yield* writeGoogleAIPlanState(google.storage, { activeLimit: hit, lastLimitHit: hit })
      return true
    })
  // GoogleAIPlanPlugin adds a 15s Retry-After when Google gives none, so a short wait is not the limit's reset.
  if (kind === "quota") return yield* record(now + Math.max(GOOGLE_SUSTAINED_HOLD_MS, Math.round(wait * 1000)))
  if (kind === "burst" && input.status === 429) {
    const streak = google.streak
    if (streak.firstAt === undefined || streak.lastAt === undefined || now - streak.lastAt > GOOGLE_STREAK_GAP_MS)
      streak.firstAt = now
    streak.lastAt = now
    if (now - streak.firstAt >= GOOGLE_SUSTAINED_MS) {
      const resetsAt = now + Math.max(GOOGLE_SUSTAINED_HOLD_MS, Math.round(wait * 1000))
      // A 429 soon after the hold ends, with still no success, continues this streak and extends the limit.
      streak.lastAt = resetsAt
      google.burst.until = undefined
      yield* Effect.logWarning("Google AI plan returned only 429s; treating it as the plan's limit", {
        since: new Date(streak.firstAt).toISOString(),
        resetsAt: new Date(resetsAt).toISOString(),
        model: input.modelID,
        message: original.slice(0, 300),
      })
      return yield* record(resetsAt, GOOGLE_SUSTAINED_SOURCE)
    }
  }
  if (kind === "burst") {
    const seconds = Math.min(GOOGLE_BURST_MAX_SECONDS, Math.max(1, wait > 0 ? wait : GOOGLE_BURST_DEFAULT_SECONDS))
    google.burst.until = now + Math.round(seconds * 1000)
    return true
  }
  return false
})

const GOOGLE_SUSTAINED_SOURCE = "sustained-429"

function googleOriginalMessage(header: string | null) {
  if (!header) return undefined
  try {
    return decodeURIComponent(header) || undefined
  } catch {
    return undefined
  }
}

// The plan-limit window that covers `modelID` right now, or undefined.
function activeGoogleLimit(state: GoogleAIPlanState, modelID: string, now: number) {
  const active = state.activeLimit
  if (!active) return undefined
  if (active.resetsAt !== undefined && active.resetsAt <= now) return undefined
  if (active.modelID !== undefined && active.modelID !== modelID) return undefined
  return active
}

function refLabel(ref: Model.Ref) {
  return `${ref.providerID}/${ref.id}${ref.variant ? `#${ref.variant}` : ""}`
}

// A session's model call failed on the Google AI plan while the plan's limit is up: switch the session to the same
// model and variant on Antigravity, when Antigravity offers it, and retry right away there.
const failoverGoogleAIPlanSession = Effect.fn("QuotaPlugin.failoverGoogleAIPlanSession")(function* (
  ctx: Context,
  google: GoogleAIPlanSources,
  event: SessionHooks["retry"],
  append: (row: GoogleFailoverRow) => Promise<void>,
) {
  if (event.model.providerID !== GOOGLE_AI_PLAN_ID) return
  if (event.error.status !== 402 && event.error.status !== 429) return
  const now = yield* Clock.currentTimeMillis
  const state = yield* readGoogleAIPlanState(google.storage)
  const active = activeGoogleLimit(state, event.model.id, now)
  if (!active) return
  const models = (yield* ctx.model.list()).data
  const target = models.find((model) => model.providerID === FALLBACK_PROVIDER_ID && model.id === event.model.id)
  if (!target) return
  if (event.model.variant !== undefined && !target.variants.some((variant) => variant.id === event.model.variant))
    return
  const to = Model.Ref.make({ ...event.model, providerID: Provider.ID.make(FALLBACK_PROVIDER_ID) })
  yield* ctx.session.switchModel({ sessionID: event.sessionID, model: to })
  event.decision = { retry: true, delay: 0 }
  const row: GoogleFailoverRow = {
    ts: new Date(now).toISOString(),
    from: refLabel(event.model),
    to: refLabel(to),
    reason: "plan-limit",
    resets_at: active.resetsAt ?? null,
    session_id: event.sessionID,
    agent: event.agent,
    source: "session-retry",
    limit_source: active.source ?? "google",
    google_message: active.message ?? null,
  }
  yield* Effect.logWarning("moved a session off the Google AI plan while its limit is up", row)
  yield* Effect.tryPromise(() => append(row)).pipe(
    Effect.catchCause((cause) => Effect.logWarning("failed to append the Gemini failover ledger", { cause })),
  )
})

// 2026-12-16: the spent Ultra plan answered "You've reached your monthly Google AI Ultra allowance in third-party apps."
const GOOGLE_ALLOWANCE_PATTERN = /allowance/i
const GOOGLE_QUOTA_PATTERN = /usage limit|daily limit|today['’]s .*limit|per day|monthly.*limit|allowance/i
// Plan eligibility, unsupported models and regions: none of these is a spent allowance.
const GOOGLE_NOT_QUOTA_PATTERN =
  /isn't available|is not available|doesn't have an eligible|eligible .*plan|region|location is not supported/i

export function classifyGoogleAIPlanError(
  status: number,
  message: string,
  waitSeconds: number,
): "quota" | "burst" | "unsupported" | undefined {
  if (GOOGLE_NOT_QUOTA_PATTERN.test(message)) return status === 429 ? "unsupported" : undefined
  const quota = GOOGLE_QUOTA_PATTERN.test(message)
  // A zero limit, or a request to upgrade the tier with no reset time, means the plan doesn't include the model.
  const unsupported = /limit: 0\b/i.test(message) || (/upgrade your tier/i.test(message) && waitSeconds <= 0)
  if (status === 402) return quota && !unsupported ? "quota" : undefined
  if (status !== 429) return undefined
  if (unsupported) return "unsupported"
  return quota ? "quota" : "burst"
}

function googleErrorMessage(text: string) {
  const error = Option.getOrUndefined(decodeGoogleErrorBody(text))?.error
  if (error === undefined) return text.slice(0, 500)
  return typeof error === "string" ? error : (error.message ?? "")
}

// Retry-After is seconds or an HTTP date.
export function googleRetryAfterSeconds(value: string | null, now: number) {
  if (!value) return 0
  const seconds = Number(value)
  if (Number.isFinite(seconds)) return Math.max(0, seconds)
  const date = Date.parse(value)
  return Number.isNaN(date) ? 0 : Math.max(0, (date - now) / 1000)
}

// Google's "Please retry in 5h18m24s", or GoogleAIPlanPlugin's "It resets in 5h 18m."
export function googleMessageWaitSeconds(message: string) {
  const match = /(?:retry|resets) in ((?:\s*\d+(?:\.\d+)?\s*[hms](?![a-z]))+)/i.exec(message)?.[1]
  if (!match) return 0
  const unit = { h: 3600, m: 60, s: 1 }
  return [...match.matchAll(/(\d+(?:\.\d+)?)\s*([hms])/gi)].reduce(
    (sum, part) => sum + Number(part[1]) * unit[part[2]!.toLowerCase() as keyof typeof unit],
    0,
  )
}

type GoogleUsageRow = {
  modelID: string | null
  requests: number
  tokens: number | null
  dayRequests: number | null
  dayTokens: number | null
}

// Each assistant message is one plan request. Session usage events (title, compaction, generate, suggest) carry no
// provider, so they can't be attributed to the plan and are left out rather than guessed at. The fork guard matches
// SessionStats so a forked session's copied history is not counted twice.
function readGoogleAIPlanUsageFromDb(database: Database.Interface, now: number) {
  const monthFrom = now - 30 * DAY_MS
  const dayFrom = now - DAY_MS
  return database.db
    .all<GoogleUsageRow>(
      sql`
      WITH rows AS (
        SELECT
          message.time_created AS timeCreated,
          json_extract(message.data, '$.model.id') AS modelID,
          coalesce(json_extract(message.data, '$.tokens.input'), 0)
            + coalesce(json_extract(message.data, '$.tokens.output'), 0)
            + coalesce(json_extract(message.data, '$.tokens.reasoning'), 0)
            + coalesce(json_extract(message.data, '$.tokens.cache.read'), 0)
            + coalesce(json_extract(message.data, '$.tokens.cache.write'), 0) AS tokens
        FROM ${SessionMessageTable} AS message
        JOIN ${SessionTable} AS session ON session.id = message.session_id
        WHERE message.type = 'assistant'
          AND message.time_created >= ${monthFrom}
          AND json_extract(message.data, '$.model.providerID') = ${GOOGLE_AI_PLAN_ID}
          AND (session.fork_session_id IS NULL OR message.time_created >= session.time_created)
      )
      SELECT
        modelID,
        count(*) AS requests,
        sum(tokens) AS tokens,
        sum(CASE WHEN timeCreated >= ${dayFrom} THEN 1 ELSE 0 END) AS dayRequests,
        sum(CASE WHEN timeCreated >= ${dayFrom} THEN tokens ELSE 0 END) AS dayTokens
      FROM rows
      GROUP BY modelID
    `,
    )
    .pipe(
      Effect.orDie,
      Effect.map((rows): GoogleAIPlanUsage => {
        const models = new Map<string, number>()
        const totals = { requests: 0, tokens: 0, dayRequests: 0, dayTokens: 0 }
        for (const row of rows) {
          totals.requests += row.requests
          totals.tokens += row.tokens ?? 0
          totals.dayRequests += row.dayRequests ?? 0
          totals.dayTokens += row.dayTokens ?? 0
          if (row.modelID) models.set(row.modelID, (models.get(row.modelID) ?? 0) + row.requests)
        }
        return {
          month: {
            requests: totals.requests,
            tokens: totals.tokens,
            models: mergeGoogleModels([...models].map(([modelID, requests]) => ({ modelID, requests }))),
          },
          day: { requests: totals.dayRequests, tokens: totals.dayTokens },
        }
      }),
    )
}

// Models that share a display name (the Flash-Lite aliases) are one row, busiest first.
function mergeGoogleModels(models: readonly { modelID: string; requests: number }[]) {
  const merged = new Map<string, { modelID: string; requests: number }>()
  for (const model of models) {
    const key = googleModelName(model.modelID)
    const current = merged.get(key)
    if (current) current.requests += model.requests
    else merged.set(key, { ...model })
  }
  return [...merged.values()].toSorted((a, b) => b.requests - a.requests)
}

function readCredentialCreatedAtFromDb(database: Database.Interface, credentialID: string) {
  return database.db
    .select({ created: CredentialTable.time_created })
    .from(CredentialTable)
    .where(eq(CredentialTable.id, Credential.ID.make(credentialID)))
    .get()
    .pipe(
      Effect.orDie,
      Effect.map((row) => row?.created),
    )
}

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
