import { Agent } from "@opencode/core/agent"
import { Credential } from "@opencode/core/credential"
import { CredentialTable } from "@opencode/core/credential/sql"
import { Database } from "@opencode/core/database/database"
import { Flag } from "@opencode/core/flag"
import { Integration } from "@opencode/core/integration"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginHost } from "@opencode/core/plugin/host"
import { GoogleAIPlanPlugin } from "@opencode/core/plugin/provider/google-ai-plan"
import { QuotaPlugin, type GoogleAIPlanUsage, type IO } from "@opencode/core/plugin/quota"
import { Model } from "@opencode/core/model"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { Project } from "@opencode/schema/project"
import { Provider } from "@opencode/core/provider"
import { Rpc } from "@opencode/core/rpc"
import { UsageLimits } from "@opencode/core/usage-limits"
import { Money } from "@opencode/schema/money"
import { Quota } from "@opencode/schema/quota"
import { describe, expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Clock, Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { HttpClient, HttpClientResponse } from "effect/http"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const usageLimitsInfo: UsageLimits.Info = {
  workspace: {
    id: "wrk_1",
    name: "Personal",
    usageURL: "https://opencode.ai/wrk_1/activity/overview",
  },
  go: {
    rolling: { percent: 15, limited: false, resetsAt: 1_765_000_000_000 },
    weekly: { percent: 40, limited: false, resetsAt: 1_765_400_000_000 },
    monthly: { percent: 25, limited: false, resetsAt: 1_766_000_000_000 },
  },
  budgets: [
    {
      id: "b_all",
      limit: Money.USD.make(20),
      spent: Money.USD.make(4.5),
      scope: "each",
      per: "set",
      coverage: "all",
      models: [],
      vendors: [],
      picked: false,
      shared: false,
      resetsAt: 1_766_000_000_000,
    },
  ],
}

const it = testEffect(
  Layer.merge(
    PluginTestLayer,
    Layer.succeed(
      UsageLimits.Service,
      UsageLimits.Service.of({
        get: () => Effect.succeed(usageLimitsInfo),
      }),
    ),
  ),
)

const agyOutput = JSON.stringify({
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.65,
              reset_time: "2026-12-11T03:05:10Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.94,
              reset_time: "2026-12-05T04:42:21Z",
            },
          ],
        },
      ],
    },
  },
})

describe("QuotaPlugin", () => {
  it.effect(
    "aggregates live quotas across Claude Agent accounts, OpenAI Codex, Antigravity, OpenCode, and Copilot",
    () =>
      Effect.gen(function* () {
        const credentials = yield* Credential.Service
        const pluginService = yield* Plugin.Service
        const rpc = yield* Rpc.Service

        yield* credentials.create({
          integrationID: Integration.ID.make("openai"),
          label: "ChatGPT Pro",
          value: Credential.OAuth.make({
            type: "oauth",
            methodID: Integration.MethodID.make("chatgpt-browser"),
            access: "tok_openai",
            refresh: "ref_openai",
            expires: Date.now() + 3_600_000,
            metadata: { accountID: "acct_123" },
          }),
        })

        yield* credentials.create({
          integrationID: Integration.ID.make("github-copilot"),
          label: "Copilot",
          value: Credential.OAuth.make({
            type: "oauth",
            methodID: Integration.MethodID.make("github-device"),
            access: "tok_copilot",
            refresh: "",
            expires: Date.now() + 3_600_000,
          }),
        })

        const setupHost = yield* PluginHost.make(pluginService, "test.providers")
        yield* setupHost.provider.transform((editor) => {
          editor.add({
            info: {
              id: Provider.ID.claudeAgent,
              name: "Claude Agent",
              activation: "auto",
              package: "@opencode/claude-agent",
              // claude-alias is signed into the same account as claude-default, so it must not show twice.
              settings: { configDir: ["/tmp/claude-default", "/tmp/claude-work", "/tmp/claude-alias"] },
            },
            models: [],
          })
          editor.add({
            info: {
              id: Provider.ID.openai,
              name: "OpenAI",
              activation: "auto",
              package: "@opencode/ai/providers/openai",
            },
            models: [],
          })
          editor.add({
            info: {
              id: Provider.ID.make("opencode"),
              name: "OpenCode",
              activation: "auto",
              package: "@opencode/ai/providers/openai",
            },
            models: [],
          })
          editor.add({
            info: {
              id: Provider.ID.githubCopilot,
              name: "GitHub Copilot",
              activation: "auto",
              package: "@opencode/ai/providers/openai",
            },
            models: [],
          })
        })

        const http = HttpClient.make((request) => {
          if (request.url.startsWith("https://api.anthropic.com/api/oauth/usage")) {
            const auth = request.headers.authorization ?? ""
            const pct = auth.includes("work") ? 12 : 4
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  five_hour: { utilization: pct, resets_at: "2026-12-05T06:00:00Z" },
                  seven_day: { utilization: pct + 20, resets_at: "2026-12-09T03:00:00Z" },
                }),
              ),
            )
          }
          if (request.url.startsWith("https://chatgpt.com/backend-api/wham/usage")) {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  plan_type: "pro",
                  rate_limit: {
                    limit_reached: false,
                    primary_window: { used_percent: 9, limit_window_seconds: 18_000, reset_at: 1_765_010_000 },
                    secondary_window: { used_percent: 31, limit_window_seconds: 604_800, reset_at: 1_765_500_000 },
                  },
                }),
              ),
            )
          }
          if (request.url.startsWith("https://api.github.com/copilot_internal/user")) {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  copilot_plan: "individual_pro",
                  quota_reset_date: "2026-12-31T00:00:00Z",
                  quota_snapshots: {
                    premium_interactions: {
                      entitlement: 300,
                      remaining: 240,
                      percent_remaining: 80,
                      unlimited: false,
                    },
                  },
                }),
              ),
            )
          }
          return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({}, { status: 404 })))
        })

        const fakeIO: IO = {
          homedir: () => "/tmp",
          env: () => ({}),
          whichAgy: () => "/usr/local/bin/agy",
          runAgyUsage: async () => agyOutput,
          readClaudeCredential: async (dir) => ({
            accessToken: dir.endsWith("work") ? "tok_work" : "tok_default",
            subscriptionType: "max",
            accountID: dir.endsWith("work") ? "acct_work" : "acct_default",
          }),
        }

        const quotaPlugin = QuotaPlugin.make(fakeIO)
        const host = yield* PluginHost.make(pluginService, quotaPlugin.id)
        yield* quotaPlugin.effect(host).pipe(Effect.provideService(HttpClient.HttpClient, http))

        const raw = yield* rpc.call(Quota.Definition.id, "get", {})
        const snapshot = raw as Quota.Snapshot

        expect(snapshot.providers.map((p) => p.providerID)).toEqual([
          "claude-agent",
          "github-copilot",
          "antigravity",
          "openai",
          "opencode",
        ])

        const claude = snapshot.providers.find((p) => p.providerID === "claude-agent")!
        expect(claude.groups.map((g) => g.title)).toEqual(["Account · claude-default", "Account · claude-work"])
        expect(claude.groups[0]?.windows[0]).toMatchObject({
          label: "5-hour",
          usedPercent: 4,
          remainingText: "96% left",
        })
        expect(claude.groups[1]?.windows[1]).toMatchObject({
          label: "Weekly",
          usedPercent: 32,
          remainingText: "68% left",
          periodMs: 7 * 86_400_000,
        })

        const agy = snapshot.providers.find((p) => p.providerID === "antigravity")!
        expect(agy.groups[0]?.windows.map((w) => [w.label, w.usedPercent, w.remainingText])).toEqual([
          ["5-hour", 6, "94% left"],
          ["Weekly", 35, "65% left"],
        ])

        const openai = snapshot.providers.find((p) => p.providerID === "openai")!
        expect(openai.groups[0]?.plan).toBe("pro")
        expect(openai.groups[0]?.windows.map((w) => [w.label, w.usedPercent, w.remainingText])).toEqual([
          ["5-hour", 9, "91% left"],
          ["Weekly", 31, "69% left"],
        ])
        expect(openai.groups[0]?.windows.map((w) => w.periodMs)).toEqual([18_000_000, 604_800_000])

        const opencode = snapshot.providers.find((p) => p.providerID === "opencode")!
        expect(opencode.groups.map((g) => g.id)).toEqual(["go", "console"])
        expect(opencode.groups[1]?.windows[0]?.remainingText).toBe("$15.50 left of $20.00")

        const copilot = snapshot.providers.find((p) => p.providerID === "github-copilot")!
        expect(copilot.groups[0]?.windows[0]).toMatchObject({
          label: "Premium requests",
          usedPercent: 20,
          remainingText: "240 / 300 left",
          periodMs: 30 * 86_400_000,
        })
      }),
  )

  it.effect("includes Anthropic weekly_scoped model limits like Fable without duplicating legacy buckets", () =>
    Effect.gen(function* () {
      const pluginService = yield* Plugin.Service
      const rpc = yield* Rpc.Service

      const setupHost = yield* PluginHost.make(pluginService, "test.providers.scoped")
      yield* setupHost.provider.transform((editor) => {
        editor.add({
          info: {
            id: Provider.ID.claudeAgent,
            name: "Claude Agent",
            activation: "auto",
            package: "@opencode/claude-agent",
            settings: { configDir: ["/tmp/claude-default"] },
          },
          models: [],
        })
      })

      const http = HttpClient.make((request) => {
        if (request.url.startsWith("https://api.anthropic.com/api/oauth/usage")) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                five_hour: null,
                seven_day: { utilization: 65.0, resets_at: "2026-12-16T03:00:00Z" },
                seven_day_opus: { utilization: 10.0, resets_at: "2026-12-16T03:00:00Z" },
                seven_day_sonnet: null,
                limits: [
                  {
                    kind: "weekly_all",
                    group: "weekly",
                    percent: 65,
                    resets_at: "2026-12-16T03:00:00Z",
                    scope: null,
                  },
                  {
                    kind: "weekly_scoped",
                    group: "weekly",
                    percent: 100,
                    percent_precise: 100.0,
                    resets_at: "2026-12-16T03:00:00Z",
                    scope: { model: { id: null, display_name: "Fable" }, surface: null },
                  },
                  {
                    kind: "weekly_scoped",
                    group: "weekly",
                    percent: 10,
                    resets_at: "2026-12-16T03:00:00Z",
                    scope: { model: { id: "opus", display_name: "Opus" }, surface: null },
                  },
                ],
              }),
            ),
          )
        }
        return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({}, { status: 404 })))
      })

      const fakeIO: IO = {
        homedir: () => "/tmp",
        env: () => ({}),
        whichAgy: () => undefined,
        runAgyUsage: async () => "",
        readClaudeCredential: async () => ({
          accessToken: "tok_default",
          subscriptionType: "max",
          accountID: "acct_default",
        }),
      }

      const quotaPlugin = QuotaPlugin.make(fakeIO)
      const host = yield* PluginHost.make(pluginService, quotaPlugin.id)
      yield* quotaPlugin.effect(host).pipe(Effect.provideService(HttpClient.HttpClient, http))

      const snapshot = (yield* rpc.call(Quota.Definition.id, "get", {})) as Quota.Snapshot
      const claude = snapshot.providers.find((p) => p.providerID === "claude-agent")!
      expect(claude.groups[0]?.windows).toEqual([
        {
          id: "5h",
          label: "5-hour",
          usedPercent: 0,
          remainingText: "100% left",
          periodMs: 5 * 3_600_000,
          limited: false,
        },
        {
          id: "7d",
          label: "Weekly",
          usedPercent: 65,
          remainingText: "35% left",
          resetsAt: Date.parse("2026-12-16T03:00:00Z"),
          periodMs: 7 * 86_400_000,
          limited: false,
        },
        {
          id: "7d-opus",
          label: "Weekly (Opus)",
          usedPercent: 10,
          remainingText: "90% left",
          resetsAt: Date.parse("2026-12-16T03:00:00Z"),
          periodMs: 7 * 86_400_000,
          limited: false,
        },
        {
          id: "7d-fable",
          label: "Weekly (Fable)",
          usedPercent: 100,
          remainingText: "0% left",
          resetsAt: Date.parse("2026-12-16T03:00:00Z"),
          periodMs: 7 * 86_400_000,
          limited: true,
        },
      ])
    }),
  )
})

const DAY = 86_400_000
const googleProviderID = Provider.ID.make("google-ai-plan")
const googleContext = (modelID = "gemini-4-hydrogen") => ({
  sessionID: Session.ID.make("ses_google_quota"),
  agent: Agent.ID.make("build"),
  model: Model.Ref.make({ providerID: googleProviderID, id: Model.ID.make(modelID) }),
  kind: "primary" as const,
})

const googleUsage: GoogleAIPlanUsage = {
  month: {
    requests: 42,
    tokens: 1_400_000,
    models: [
      { modelID: "gemini-4-neon", requests: 28 },
      { modelID: "gemini-4-hydrogen", requests: 10 },
      { modelID: "gemini-3.5-flash-lite", requests: 4 },
    ],
  },
  day: { requests: 12, tokens: 380_000 },
}

const baseIO: IO = {
  homedir: () => "/tmp",
  env: () => ({}),
  whichAgy: () => undefined,
  runAgyUsage: async () => "",
  readClaudeCredential: async () => undefined,
}

const googleFixture = (options: { readonly io?: Partial<IO>; readonly googlePlugin?: boolean } = {}) =>
  Effect.gen(function* () {
    const pluginService = yield* Plugin.Service
    const rpc = yield* Rpc.Service
    const credentials = yield* Credential.Service
    const hooks = yield* PluginHooks.Service
    const credential = yield* credentials.create({
      integrationID: Integration.ID.make("google-ai-plan"),
      label: "Google account",
      value: Credential.OAuth.make({
        type: "oauth",
        methodID: Integration.MethodID.make("google"),
        access: "tok_google",
        refresh: "ref_google",
        expires: Date.now() + 3_600_000,
        metadata: { email: "ultra@example.com", sub: "sub_google" },
      }),
    })
    const http = HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({}, { status: 404 }))),
    )
    // The provider plugin rewrites Google's errors first, as it does in the app (it runs in "pre", quota in "post").
    if (options.googlePlugin) {
      const googleHost = yield* PluginHost.make(pluginService, "test.google-ai-plan")
      yield* GoogleAIPlanPlugin.effect(googleHost).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provide(Flag.testLayer([], { app: { channel: "dev" }, overrides: "google_ai_plan" })),
      )
    }
    const setupHost = yield* PluginHost.make(pluginService, "test.providers.google")
    yield* setupHost.provider.transform((editor) => {
      if (editor.get(googleProviderID)) return
      editor.add({
        info: {
          id: googleProviderID,
          name: "Google AI Ultra plan",
          activation: "auto",
          package: "@opencode/ai/providers/google/interactions",
        },
        models: [],
      })
    })
    const quotaPlugin = QuotaPlugin.make({ ...baseIO, ...options.io })
    const host = yield* PluginHost.make(pluginService, quotaPlugin.id)
    yield* quotaPlugin.effect(host).pipe(Effect.provideService(HttpClient.HttpClient, http))

    const respond = (response: Response, modelID?: string) =>
      hooks.trigger("session", "http.response", {
        ...googleContext(modelID),
        request: new Request("https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota"),
        response,
      })
    const entry = Effect.gen(function* () {
      const snapshot = (yield* rpc.call(Quota.Definition.id, "get", {})) as Quota.Snapshot
      return snapshot.providers.find((provider) => provider.providerID === "google-ai-plan")!
    })
    return { credential, respond, entry, hooks, host: setupHost }
  })

describe("QuotaPlugin google-ai-plan", () => {
  it.effect("shows the account, observed usage and the 7-day reconnect countdown, with no fabricated windows", () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const test = yield* googleFixture({
        io: {
          readGoogleAIPlanUsage: () => Effect.succeed(googleUsage),
          // Signed in 1h55m ago, so 6d 22h05m are left.
          readCredentialCreatedAt: () => Effect.succeed(now - 2 * 3_600_000 + 5 * 60_000),
        },
      })
      const entry = yield* test.entry
      expect(entry).toEqual({
        providerID: "google-ai-plan",
        name: "Google AI Ultra plan",
        status: "info",
        groups: [
          {
            id: "ultra",
            title: "ultra@example.com",
            plan: "Ultra",
            note: [
              "30d: 42 req · 1.4M tok (Neon 28 · Hydrogen 10 · Flash-Lite 4) · 24h: 12 req · 380k tok",
              "No Google usage meter yet · Reconnect in 6d 22h",
            ].join("\n"),
            windows: [],
          },
        ],
      })
    }),
  )

  it.effect("warns that the sign-in may have expired after 7 days, and says when nothing was used", () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const test = yield* googleFixture({
        io: {
          readGoogleAIPlanUsage: () =>
            Effect.succeed({ month: { requests: 0, tokens: 0, models: [] }, day: { requests: 0, tokens: 0 } }),
          readCredentialCreatedAt: () => Effect.succeed(now - 8 * DAY),
        },
      })
      const entry = yield* test.entry
      expect(entry.groups[0]?.note).toBe(
        "No OpenCode usage recorded yet (30d)\nNo Google usage meter yet · Sign-in may have expired - reconnect with Google",
      )
      expect(entry.groups[0]?.windows).toEqual([])
    }),
  )

  it.effect("counts plan requests from the session database with the fork guard, and reads the sign-in time", () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const db = (yield* Database.Service).db
      const projectID = Project.ID.make("quota-google-project")
      const rootID = Session.ID.make("ses_quota_google_root")
      const forkID = Session.ID.make("ses_quota_google_fork")
      yield* db
        .insert(ProjectTable)
        .values([{ id: projectID, worktree: AbsolutePath.make("/quota"), name: "quota", sandboxes: [] }])
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(SessionTable)
        .values([
          { id: rootID, project_id: projectID, slug: "root", directory: "/quota", version: "test" },
          {
            id: forkID,
            project_id: projectID,
            fork_session_id: rootID,
            slug: "fork",
            directory: "/quota",
            version: "test",
            time_created: now - 30 * 60_000,
          },
        ])
        .run()
        .pipe(Effect.orDie)
      const row = (
        sessionID: string,
        seq: number,
        ago: number,
        providerID: string,
        modelID: string,
        tokens: { input: number; output?: number; reasoning?: number; read?: number; write?: number },
        type: "assistant" | "user" = "assistant",
      ) => ({
        id: `msg_quota_google_${sessionID.slice(-4)}_${seq}`,
        session_id: sessionID,
        type,
        seq,
        time_created: now - ago,
        data: {
          model: { providerID, id: modelID },
          tokens: {
            input: tokens.input,
            output: tokens.output ?? 0,
            reasoning: tokens.reasoning ?? 0,
            cache: { read: tokens.read ?? 0, write: tokens.write ?? 0 },
          },
        },
      })
      yield* db
        .insert(SessionMessageTable)
        .values([
          row(rootID, 1, 3_600_000, "google-ai-plan", "gemini-4-neon", { input: 1000, output: 200, read: 300 }),
          row(rootID, 2, 2 * DAY, "google-ai-plan", "gemini-4-neon", { input: 1500, output: 400, reasoning: 100 }),
          row(rootID, 3, 3 * DAY, "google-ai-plan", "gemini-4-hydrogen", { input: 500 }),
          row(rootID, 4, 5 * 3_600_000, "google-ai-plan", "gemini-3.5-flash-lite", { input: 10 }),
          row(rootID, 5, 6 * 3_600_000, "google-ai-plan", "gemini-flash-lite-latest", { input: 5, write: 5 }),
          // Outside 30 days, another provider, and a user message: none count.
          row(rootID, 6, 40 * DAY, "google-ai-plan", "gemini-4-neon", { input: 9_999 }),
          row(rootID, 7, 3_600_000, "anthropic", "claude-opus", { input: 9_999 }),
          row(rootID, 8, 3_600_000, "google-ai-plan", "gemini-4-neon", { input: 9_999 }, "user"),
          // The fork's copy of history from before the fork is the root's usage, not new usage.
          row(forkID, 1, 2 * 3_600_000, "google-ai-plan", "gemini-4-neon", { input: 9_999 }),
          row(forkID, 2, 10 * 60_000, "google-ai-plan", "gemini-4-neon", { input: 100 }),
        ] as never)
        .run()
        .pipe(Effect.orDie)

      const test = yield* googleFixture()
      // Signed in 3 days and 30 minutes ago, by the test clock.
      yield* db
        .update(CredentialTable)
        .set({ time_created: now - 3 * DAY - 30 * 60_000 })
        .where(eq(CredentialTable.id, test.credential.id))
        .run()
        .pipe(Effect.orDie)
      const entry = yield* test.entry
      // 30d: neon 1500 + 2000 + 100, hydrogen 500, flash-lite 10 + 10. 24h: 1500 + 10 + 10 + 100.
      expect(entry.groups[0]?.note).toBe(
        [
          "30d: 6 req · 4.1k tok (Neon 3 · Flash-Lite 2 · Hydrogen 1) · 24h: 4 req · 1.6k tok",
          "No Google usage meter yet · Reconnect in 3d 23h",
        ].join("\n"),
      )
    }),
  )

  it.effect(
    "turns a daily-limit 429 into a limited plan window, keeps it as calibration, and clears it on success",
    () =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const test = yield* googleFixture({
          googlePlugin: true,
          io: {
            readGoogleAIPlanUsage: () => Effect.succeed(googleUsage),
            readCredentialCreatedAt: () => Effect.succeed(now - 2 * 3_600_000 + 5 * 60_000),
          },
        })
        const event = yield* test.respond(
          Response.json(
            { error: { message: "You've reached today's AI Ultra limit for gemini-4-hydrogen in third-party apps." } },
            { status: 429, headers: { "Retry-After": "19104" } },
          ),
        )
        // The quota hook reads a clone: the session still gets the whole body.
        expect(yield* Effect.promise(() => event.response.text())).toContain("usage limit")

        const limited = yield* test.entry
        expect(limited.status).toBe("ok")
        const window = limited.groups[0]!.windows[0]!
        expect(window).toMatchObject({
          id: "plan-limit",
          label: "Plan allowance",
          usedPercent: 100,
          limited: true,
          detailText: "Hit at 42 req · 1.4M tok (30d) on Hydrogen",
        })
        expect(window.resetsAt).toBeGreaterThanOrEqual(now + 19_104_000)
        expect(window.resetsAt).toBeLessThan(now + 19_104_000 + 60_000)
        expect(limited.groups[0]!.windows).toHaveLength(1)
        expect(limited.groups[0]?.note?.split("\n")[2]).toBe("Last limit hit: 42 req · 1.4M tok in 30d on Hydrogen")

        yield* test.respond(new Response("{}", { status: 200 }))
        const cleared = yield* test.entry
        expect(cleared.status).toBe("info")
        expect(cleared.groups[0]?.windows).toEqual([])
        expect(cleared.groups[0]?.note?.split("\n")).toEqual([
          "30d: 42 req · 1.4M tok (Neon 28 · Hydrogen 10 · Flash-Lite 4) · 24h: 12 req · 380k tok",
          "No Google usage meter yet · Reconnect in 6d 22h",
          "Last limit hit: 42 req · 1.4M tok in 30d on Hydrogen",
        ])
      }),
  )

  it.effect(
    "treats a raw 402 usage limit as quota, reads its reset from the message, and keeps it past other models",
    () =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const test = yield* googleFixture({ io: { readGoogleAIPlanUsage: () => Effect.succeed(googleUsage) } })
        yield* test.respond(
          Response.json(
            { error: { message: "You've reached your monthly usage limit for this plan. Please retry in 3h0m0s." } },
            { status: 402 },
          ),
        )
        const limited = yield* test.entry
        const window = limited.groups[0]!.windows[0]!
        expect(window).toMatchObject({ id: "plan-limit", limited: true })
        expect(window.resetsAt).toBeGreaterThanOrEqual(now + 3 * 3_600_000)
        expect(window.resetsAt).toBeLessThan(now + 3 * 3_600_000 + 60_000)

        // The limit is per model: a success on another model leaves it in place.
        yield* test.respond(new Response("{}", { status: 200 }), "gemini-4-neon")
        expect((yield* test.entry).groups[0]?.windows.map((item) => item.id)).toEqual(["plan-limit"])
        yield* test.respond(new Response("{}", { status: 200 }))
        expect((yield* test.entry).groups[0]?.windows).toEqual([])
      }),
  )

  it.effect("ignores plan eligibility, unsupported model and region errors", () =>
    Effect.gen(function* () {
      const test = yield* googleFixture({
        googlePlugin: true,
        io: { readGoogleAIPlanUsage: () => Effect.succeed(googleUsage) },
      })
      const responses = [
        Response.json(
          {
            error: { message: "Using your Google AI plan requires an active subscription: https://one.google.com/ai" },
          },
          { status: 403 },
        ),
        Response.json({ error: { message: "This model is not supported for per-user quota." } }, { status: 400 }),
        Response.json(
          { error: { message: "Quota exceeded for metric: requests per day, limit: 0. Please upgrade your tier." } },
          { status: 429 },
        ),
        Response.json({ error: { message: "User location is not supported for the API use." } }, { status: 400 }),
      ]
      for (const response of responses) {
        const event = yield* test.respond(response)
        expect(event.response.status).toBe(402)
      }
      const entry = yield* test.entry
      expect(entry.groups[0]?.windows).toEqual([])
      expect(entry.groups[0]?.note).not.toContain("Last limit hit")

      // The same copy straight from Google, without the provider plugin's rewrite.
      expect(
        QuotaPlugin.classifyGoogleAIPlanError(
          402,
          "This model or feature isn't available on the Google AI Ultra plan. Switch to another Gemini model.",
          0,
        ),
      ).toBeUndefined()
      expect(
        QuotaPlugin.classifyGoogleAIPlanError(
          402,
          "Your Google account doesn't have an eligible Google AI Ultra plan. Upgrade to Google AI Ultra.",
          0,
        ),
      ).toBeUndefined()
      expect(
        QuotaPlugin.classifyGoogleAIPlanError(429, "Requests per day exceeded. Please upgrade your tier.", 0),
      ).toBe("unsupported")
      expect(
        QuotaPlugin.classifyGoogleAIPlanError(429, "Requests per day exceeded. Please upgrade your tier.", 3600),
      ).toBe("quota")
      expect(QuotaPlugin.classifyGoogleAIPlanError(429, "Quota exceeded for requests per minute.", 15)).toBe("burst")
      expect(QuotaPlugin.googleMessageWaitSeconds("It resets in 5h 18m.")).toBe(19_080)
      expect(QuotaPlugin.googleMessageWaitSeconds("Please retry in 5h18m24s.")).toBe(19_104)
      expect(QuotaPlugin.formatCount(950)).toBe("950")
      expect(QuotaPlugin.formatCount(380_000)).toBe("380k")
      expect(QuotaPlugin.formatCount(3_800_000)).toBe("3.8M")
    }),
  )

  it.effect("shows a 1-minute burst window from a per-minute 429 until the next success", () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const test = yield* googleFixture({ googlePlugin: true })
      const event = yield* test.respond(
        Response.json(
          { error: { message: "Quota exceeded for requests per minute." } },
          { status: 429, headers: { "Retry-After": "30" } },
        ),
      )
      expect(event.response.status).toBe(429)
      expect(yield* Effect.promise(() => event.response.text())).toContain("Retrying shortly")
      const limited = yield* test.entry
      const window = limited.groups[0]!.windows[0]!
      expect(window).toMatchObject({
        id: "burst",
        label: "1-min burst",
        usedPercent: 100,
        limited: true,
        periodMs: 60_000,
      })
      expect(window.resetsAt).toBeGreaterThanOrEqual(now + 30_000)
      expect(window.resetsAt).toBeLessThan(now + 90_000)
      expect(limited.groups[0]?.note).not.toContain("Last limit hit")

      yield* test.respond(new Response("{}", { status: 200 }))
      expect((yield* test.entry).groups[0]?.windows).toEqual([])
    }),
  )

  // 2026-12-16: every plan request got a 429 for 15+ minutes, in wording that is neither a daily nor a per-minute limit.
  const unexplained429 = () =>
    Response.json(
      { error: { message: "Resource has been exhausted (e.g. check quota)." } },
      { status: 429, headers: { "Retry-After": "10" } },
    )

  it.effect("treats 3 minutes of nothing but 429s as the plan's limit, keeping Google's words, until a success", () =>
    Effect.gen(function* () {
      const test = yield* googleFixture({
        googlePlugin: true,
        io: { readGoogleAIPlanUsage: () => Effect.succeed(googleUsage) },
      })
      const event = yield* test.respond(unexplained429(), "gemini-4-neon")
      // The session still sees the neutral, retryable copy.
      expect(event.response.status).toBe(429)
      expect(yield* Effect.promise(() => event.response.text())).toContain("Retrying shortly")
      expect((yield* test.entry).groups[0]?.windows.map((item) => item.id)).toEqual(["burst"])

      yield* TestClock.adjust("2 minutes")
      yield* test.respond(unexplained429(), "gemini-4-neon")
      expect((yield* test.entry).groups[0]?.windows.map((item) => item.id)).toEqual(["burst"])

      yield* TestClock.adjust("61 seconds")
      const now = yield* Clock.currentTimeMillis
      yield* test.respond(unexplained429(), "gemini-4-neon")
      const limited = yield* test.entry
      expect(limited.groups[0]?.windows.map((item) => item.id)).toEqual(["plan-limit"])
      const window = limited.groups[0]!.windows[0]!
      expect(window).toMatchObject({ limited: true, detailText: "Hit at 42 req · 1.4M tok (30d) on Neon" })
      expect(window.resetsAt).toBe(now + QuotaPlugin.GOOGLE_SUSTAINED_HOLD_MS)
      expect(limited.groups[0]?.note?.split("\n").at(-1)).toBe(
        "Only 429s for 3m+ · Google said: Resource has been exhausted (e.g. check quota).",
      )

      // Once the hold ends, a 429 with still no success in between continues the streak and extends the limit.
      yield* TestClock.adjust("31 minutes")
      expect((yield* test.entry).groups[0]?.windows).toEqual([])
      yield* test.respond(unexplained429(), "gemini-4-neon")
      expect((yield* test.entry).groups[0]?.windows.map((item) => item.id)).toEqual(["plan-limit"])

      yield* test.respond(new Response("{}", { status: 200 }), "gemini-4-neon")
      const cleared = yield* test.entry
      expect(cleared.groups[0]?.windows).toEqual([])
      expect(cleared.groups[0]?.note).not.toContain("Google said")
    }),
  )

  it.effect("starts the 429 streak over after a success or a long pause", () =>
    Effect.gen(function* () {
      const test = yield* googleFixture({ googlePlugin: true })
      yield* test.respond(unexplained429())
      yield* TestClock.adjust("2 minutes")
      yield* test.respond(new Response("{}", { status: 200 }))
      yield* TestClock.adjust("2 minutes")
      yield* test.respond(unexplained429())
      expect((yield* test.entry).groups[0]?.windows.map((item) => item.id)).toEqual(["burst"])

      yield* TestClock.adjust("6 minutes")
      yield* test.respond(unexplained429())
      yield* TestClock.adjust("2 minutes")
      yield* test.respond(unexplained429())
      expect((yield* test.entry).groups[0]?.windows.map((item) => item.id)).toEqual(["burst"])
    }),
  )

  it.effect("keeps Google's original daily-limit message with the hit, past the provider's rewrite", () =>
    Effect.gen(function* () {
      const test = yield* googleFixture({ googlePlugin: true })
      const original = "You’ve reached today’s AI Ultra limit for gemini-4-hydrogen in third-party apps."
      const event = yield* test.respond(
        Response.json({ error: { message: original } }, { status: 429, headers: { "Retry-After": "600" } }),
      )
      expect(yield* Effect.promise(() => event.response.text())).not.toContain("third-party apps")
      expect((yield* test.entry).groups[0]?.note?.split("\n").at(-1)).toBe(`Limit hit · Google said: ${original}`)
    }),
  )

  // 2026-12-16: the spent plan said this on a 429 with no Retry-After; it waited out 3 minutes of 429s every 30 minutes.
  it.effect("records a spent monthly allowance from its first 429, past the provider's neutral rewrite", () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const test = yield* googleFixture({ googlePlugin: true })
      const original =
        "You've reached your monthly Google AI Ultra allowance in third-party apps. Switch to a Gemini API key (https://aistudio.google.com/apikey) or wait for it to reset."
      const event = yield* test.respond(Response.json({ error: { message: original } }, { status: 429 }), "gemini-4-neon")
      // Worded as a usage limit, so OpenCode doesn't retry a spent plan when the session can't fail over.
      expect(event.response.status).toBe(429)
      expect(yield* Effect.promise(() => event.response.text())).toContain("usage limit")
      const limited = yield* test.entry
      expect(limited.groups[0]?.windows.map((item) => item.id)).toEqual(["plan-limit"])
      expect(limited.groups[0]!.windows[0]!.resetsAt).toBe(now + QuotaPlugin.GOOGLE_SUSTAINED_HOLD_MS)
      expect(limited.groups[0]?.note?.split("\n").at(-1)).toBe(`Limit hit · Google said: ${original}`)
      expect(QuotaPlugin.classifyGoogleAIPlanError(429, original, 0)).toBe("quota")
      // The allowance covers the whole plan, so the hit names no model, and Google's own reset time in the message sets
      // the hold.
      expect(limited.groups[0]!.windows[0]!.detailText).not.toContain("on Neon")
      yield* test.respond(
        Response.json({ error: { message: `${original} Please retry in 5h0m0s.` } }, { status: 429 }),
        "gemini-4-hydrogen",
      )
      expect((yield* test.entry).groups[0]!.windows[0]!.resetsAt).toBe(now + 5 * 3_600_000)
    }),
  )

  it.effect("moves a running session to the same model on Antigravity while the plan's limit is up", () =>
    Effect.gen(function* () {
      const rows: QuotaPlugin.GoogleFailoverRow[] = []
      const test = yield* googleFixture({
        googlePlugin: true,
        io: { appendFailoverRow: async (row) => void rows.push(row) },
      })
      const antigravity = Provider.ID.make("antigravity")
      yield* test.host.provider.transform((editor) => {
        if (editor.get(antigravity)) return
        editor.add({
          info: Provider.Info.empty(antigravity),
          models: [
            {
              ...Model.Info.default(antigravity, Model.ID.make("gemini-4-neon")),
              variants: [{ id: Model.VariantID.make("medium") }],
            },
          ],
        })
      })
      const session = yield* test.host.session.create({ title: "Ultra failover" })
      const ultra = Model.Ref.make({
        providerID: googleProviderID,
        id: Model.ID.make("gemini-4-neon"),
        variant: Model.VariantID.make("medium"),
      })
      yield* test.host.session.switchModel({ sessionID: session.id, model: ultra })
      const retry = (model: Model.Ref, status = 429) =>
        test.hooks
          .trigger("session", "retry", {
            sessionID: session.id,
            agent: Agent.ID.make("build"),
            model,
            error: { type: "provider", message: "Google is limiting requests right now.", status },
            attempt: 2,
            decision: { retry: true, delay: 15_000 },
          })
          .pipe(Effect.map((event) => event.decision))
      const model = () => test.host.session.get({ sessionID: session.id }).pipe(Effect.map((info) => info.model))

      // No limit yet: the plan's own retry stands.
      expect(yield* retry(ultra)).toEqual({ retry: true, delay: 15_000 })
      expect(yield* model()).toEqual(ultra)

      yield* test.respond(
        Response.json(
          { error: { message: "You've reached today's AI Ultra limit for gemini-4-neon in third-party apps." } },
          { status: 429, headers: { "Retry-After": "3600" } },
        ),
        "gemini-4-neon",
      )
      // A variant Antigravity doesn't offer stays where it is.
      const high = Model.Ref.make({ ...ultra, variant: Model.VariantID.make("high") })
      expect(yield* retry(high, 402)).toEqual({ retry: true, delay: 15_000 })
      expect(rows).toEqual([])

      // The daily limit's 402 isn't retryable on the plan, but is retried at once on Antigravity.
      expect(yield* retry(ultra, 402)).toEqual({ retry: true, delay: 0 })
      expect(yield* model()).toEqual(Model.Ref.make({ ...ultra, providerID: antigravity }))
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        from: "google-ai-plan/gemini-4-neon#medium",
        to: "antigravity/gemini-4-neon#medium",
        reason: "plan-limit",
        session_id: session.id,
        agent: "build",
        source: "session-retry",
        limit_source: "google",
        google_message: "You've reached today's AI Ultra limit for gemini-4-neon in third-party apps.",
      })
      expect(rows[0]!.resets_at).toBeGreaterThan(Date.parse(rows[0]!.ts))
    }),
  )
})
