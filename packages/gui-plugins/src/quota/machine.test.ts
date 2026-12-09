import { describe, expect, test } from "bun:test"
import type { Quota } from "@opencode/schema/quota"
import {
  createQuotaState,
  formatResetDuration,
  windowPace,
  primaryProviderWindow,
  selectQuotaView,
  transitionQuota,
} from "./machine"

const sampleSnapshot: Quota.Snapshot = {
  fetchedAt: 1_700_000_000_000,
  providers: [
    {
      providerID: "claude-agent",
      name: "Claude Agent",
      status: "ok",
      groups: [
        {
          id: "default",
          title: "Account · default",
          plan: "max",
          windows: [
            {
              id: "5h",
              label: "5-hour",
              usedPercent: 18,
              remainingText: "82% left",
              resetsAt: 1_700_000_000_000 + 7_200_000,
              limited: false,
            },
            {
              id: "7d",
              label: "Weekly",
              usedPercent: 42,
              remainingText: "58% left",
              resetsAt: 1_700_000_000_000 + 3 * 86_400_000,
              limited: false,
            },
          ],
        },
      ],
    },
    {
      providerID: "antigravity",
      name: "Google Antigravity",
      status: "ok",
      groups: [
        {
          id: "gemini",
          title: "Gemini Models",
          windows: [
            {
              id: "gemini-5h",
              label: "5-hour",
              usedPercent: 6,
              remainingText: "94% left",
              resetsAt: 1_700_000_000_000 + 10_800_000,
              limited: false,
            },
            {
              id: "gemini-weekly",
              label: "Weekly",
              usedPercent: 35,
              remainingText: "65% left",
              resetsAt: 1_700_000_000_000 + 6 * 86_400_000,
              limited: false,
            },
          ],
        },
      ],
    },
  ],
}

describe("quota GUI machine", () => {
  test("transitions through load -> ready -> refresh while keeping cached snapshot visible", () => {
    const start = createQuotaState()
    const loading = transitionQuota(start, { type: "load", key: "srv-1", refresh: false })

    expect(selectQuotaView(loading.state)).toEqual({ status: "loading" })
    expect(loading.effects).toEqual([
      { type: "fetch", attempt: 1, key: "srv-1", refresh: false, delayMs: 0 },
    ])

    const ready = transitionQuota(loading.state, {
      type: "loaded",
      attempt: 1,
      snapshot: sampleSnapshot,
    })

    expect(selectQuotaView(ready.state)).toEqual({
      status: "ready",
      snapshot: sampleSnapshot,
      refreshing: false,
    })

    const refreshing = transitionQuota(ready.state, { type: "load", key: "srv-1", refresh: true })

    expect(selectQuotaView(refreshing.state)).toEqual({
      status: "ready",
      snapshot: sampleSnapshot,
      refreshing: true,
    })
    expect(refreshing.effects).toEqual([
      { type: "fetch", attempt: 2, key: "srv-1", refresh: true, delayMs: 0 },
    ])
  })

  test("retries once after a transient cold-location RPC error before failing", () => {
    const loading = transitionQuota(createQuotaState(), { type: "load", key: "srv-1", refresh: false })

    const retried = transitionQuota(loading.state, {
      type: "failed",
      attempt: 1,
      message: "RPC is unavailable",
      transient: true,
    })

    expect(selectQuotaView(retried.state)).toEqual({ status: "loading" })
    expect(retried.effects).toEqual([
      { type: "fetch", attempt: 2, key: "srv-1", refresh: false, delayMs: 300 },
    ])

    const failed = transitionQuota(retried.state, {
      type: "failed",
      attempt: 2,
      message: "RPC is unavailable",
      transient: true,
    })

    expect(selectQuotaView(failed.state)).toEqual({
      status: "failed",
      message: "RPC is unavailable",
    })
  })

  test("selects the tightest quota window for the active provider", () => {
    const claude = primaryProviderWindow(sampleSnapshot, "claude-agent")

    expect(claude).toEqual({
      providerName: "Claude Agent",
      window: sampleSnapshot.providers[0]!.groups[0]!.windows[1]!,
    })

    const agy = primaryProviderWindow(sampleSnapshot, "antigravity")

    expect(agy).toEqual({
      providerName: "Google Antigravity",
      window: sampleSnapshot.providers[1]!.groups[0]!.windows[1]!,
    })
  })

  test("formats reset durations cleanly across minutes, hours, and days", () => {
    const base = 1_700_000_000_000

    expect(formatResetDuration(base + 18 * 60_000, base)).toBe("18m")
    expect(formatResetDuration(base + 195 * 60_000, base)).toBe("3h 15m")
    expect(formatResetDuration(base + (2 * 1440 + 5 * 60) * 60_000, base)).toBe("2d 5h")
  })

  test("compares usage with how far the window has run", () => {
    const now = 1_700_000_000_000
    const week = 7 * 86_400_000
    const base = { id: "7d", label: "Weekly", limited: false, periodMs: week }

    expect(windowPace({ ...base, usedPercent: 40, resetsAt: now + week * 0.75 }, now)).toEqual({
      elapsed: 0.25,
      elapsedPercent: 25,
      deltaPoints: 15,
    })
    expect(windowPace({ ...base, usedPercent: 10, resetsAt: now + week / 2 }, now)?.deltaPoints).toBe(-40)
    expect(windowPace({ ...base, usedPercent: 10, resetsAt: now - 1000 }, now)?.elapsed).toBe(1)
    expect(windowPace({ id: "cap", label: "Credit cap", limited: false, usedPercent: 10, resetsAt: now }, now)).toBe(
      undefined,
    )
  })
})
