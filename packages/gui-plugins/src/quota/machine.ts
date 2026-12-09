import type { Quota } from "@opencode/schema/quota"

export const QUOTA_LOAD_TIMEOUT_MS = 15_000

export type QuotaState =
  | { readonly status: "idle"; readonly issued: number }
  | {
      readonly status: "loading"
      readonly issued: number
      readonly attempt: number
      readonly key: string
      readonly coldRetried: boolean
    }
  | {
      readonly status: "refreshing"
      readonly issued: number
      readonly attempt: number
      readonly key: string
      readonly snapshot: Quota.Snapshot
      readonly coldRetried: boolean
    }
  | {
      readonly status: "ready"
      readonly issued: number
      readonly key: string
      readonly snapshot: Quota.Snapshot
    }
  | {
      readonly status: "failed"
      readonly issued: number
      readonly key: string
      readonly message: string
    }

export type QuotaEvent =
  | { readonly type: "load"; readonly key: string; readonly refresh: boolean }
  | { readonly type: "loaded"; readonly attempt: number; readonly snapshot: Quota.Snapshot }
  | { readonly type: "failed"; readonly attempt: number; readonly message: string; readonly transient: boolean }
  | { readonly type: "pushed"; readonly key: string; readonly snapshot: Quota.Snapshot }

export type QuotaEffect =
  | { readonly type: "cancel"; readonly attempt: number }
  | {
      readonly type: "fetch"
      readonly attempt: number
      readonly key: string
      readonly refresh: boolean
      readonly delayMs: number
    }

export type QuotaTransition = {
  readonly state: QuotaState
  readonly effects: readonly QuotaEffect[]
}

export type QuotaView =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly snapshot: Quota.Snapshot; readonly refreshing: boolean }
  | { readonly status: "failed"; readonly message: string }

const NONE: readonly QuotaEffect[] = []

export function createQuotaState(): QuotaState {
  return { status: "idle", issued: 0 }
}

export function transitionQuota(state: QuotaState, event: QuotaEvent): QuotaTransition {
  if (event.type === "pushed") {
    if (state.status === "idle" || state.key !== event.key) return { state, effects: NONE }

    if (state.status === "refreshing") {
      return { state: { ...state, snapshot: event.snapshot }, effects: NONE }
    }

    if (state.status === "ready") {
      return { state: { ...state, snapshot: event.snapshot }, effects: NONE }
    }

    return { state, effects: NONE }
  }

  if (event.type === "load") {
    const attempt = state.issued + 1

    const cancel: readonly QuotaEffect[] =
      state.status === "loading" || state.status === "refreshing" ? [{ type: "cancel", attempt: state.attempt }] : NONE

    const cached =
      (state.status === "ready" || state.status === "refreshing") && state.key === event.key
        ? state.snapshot
        : undefined

    const fetch: QuotaEffect = {
      type: "fetch",
      attempt,
      key: event.key,
      refresh: event.refresh,
      delayMs: 0,
    }

    if (cached) {
      return {
        state: {
          status: "refreshing",
          issued: attempt,
          attempt,
          key: event.key,
          snapshot: cached,
          coldRetried: false,
        },
        effects: [...cancel, fetch],
      }
    }

    return {
      state: {
        status: "loading",
        issued: attempt,
        attempt,
        key: event.key,
        coldRetried: false,
      },
      effects: [...cancel, fetch],
    }
  }

  if (state.status !== "loading" && state.status !== "refreshing") {
    return { state, effects: NONE }
  }

  if (event.attempt !== state.attempt) {
    return { state, effects: NONE }
  }

  if (event.type === "loaded") {
    return {
      state: {
        status: "ready",
        issued: state.issued,
        key: state.key,
        snapshot: event.snapshot,
      },
      effects: NONE,
    }
  }

  if (event.transient && !state.coldRetried) {
    const retryAttempt = state.issued + 1

    const nextState: QuotaState =
      state.status === "refreshing"
        ? { ...state, issued: retryAttempt, attempt: retryAttempt, coldRetried: true }
        : { ...state, issued: retryAttempt, attempt: retryAttempt, coldRetried: true }

    return {
      state: nextState,
      effects: [
        {
          type: "fetch",
          attempt: retryAttempt,
          key: state.key,
          refresh: false,
          delayMs: 300,
        },
      ],
    }
  }

  if (state.status === "refreshing") {
    return {
      state: {
        status: "ready",
        issued: state.issued,
        key: state.key,
        snapshot: state.snapshot,
      },
      effects: NONE,
    }
  }

  return {
    state: {
      status: "failed",
      issued: state.issued,
      key: state.key,
      message: event.message,
    },
    effects: NONE,
  }
}

export function selectQuotaView(state: QuotaState): QuotaView {
  if (state.status === "refreshing") {
    return { status: "ready", snapshot: state.snapshot, refreshing: true }
  }

  if (state.status === "ready") {
    return { status: "ready", snapshot: state.snapshot, refreshing: false }
  }

  if (state.status === "failed") {
    return { status: "failed", message: state.message }
  }

  return { status: "loading" }
}

/**
 * Picks the most constrained quota window for the active provider so the session header indicator reflects whichever
 * rolling or weekly bucket will run out first.
 */
export function primaryProviderWindow(
  snapshot: Quota.Snapshot | undefined,
  providerID: string | undefined,
): { readonly providerName: string; readonly window: Quota.Window } | undefined {
  if (!snapshot) return undefined

  const normalized = providerID === "opencode-go" ? "opencode" : providerID

  const entry = normalized
    ? snapshot.providers.find((item) => item.providerID === normalized)
    : snapshot.providers.find((item) => item.status === "ok")

  if (!entry) return undefined

  const windows = entry.groups.flatMap((group) => group.windows)

  if (windows.length === 0) return undefined

  const tightest = windows.toSorted(
    (a, b) => Number(b.limited) - Number(a.limited) || b.usedPercent - a.usedPercent,
  )[0]

  if (!tightest) return undefined

  return { providerName: entry.name, window: tightest }
}

/**
 * Compares usage with how far the window has run, so a 40%-used weekly window that is only 20% elapsed reads as
 * burning twice as fast as an even spread would. Undefined when the provider does not report the window's length.
 */
export function windowPace(window: Quota.Window, nowMs: number) {
  if (window.resetsAt === undefined || window.periodMs === undefined || window.periodMs <= 0) return undefined

  const elapsed = Math.min(1, Math.max(0, 1 - (window.resetsAt - nowMs) / window.periodMs))
  const elapsedPercent = Math.round(elapsed * 100)

  return { elapsed, elapsedPercent, deltaPoints: Math.round(window.usedPercent) - elapsedPercent }
}

export function formatResetDuration(resetsAt: number, nowMs: number): string {
  const diffMinutes = Math.max(1, Math.round((resetsAt - nowMs) / 60_000))
  const days = Math.floor(diffMinutes / 1440)
  const hours = Math.floor((diffMinutes % 1440) / 60)
  const minutes = diffMinutes % 60

  if (days > 0) return `${days}d ${hours}h`

  if (hours > 0) return `${hours}h ${minutes}m`

  return `${minutes}m`
}
