import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { QuotaPlugin, type IO } from "@opencode/core/plugin/quota"
import { Provider } from "@opencode/core/provider"
import { Rpc } from "@opencode/core/rpc"
import { UsageLimits } from "@opencode/core/usage-limits"
import { Money } from "@opencode/schema/money"
import { Quota } from "@opencode/schema/quota"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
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
