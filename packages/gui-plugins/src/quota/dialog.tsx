import type { LocationRef } from "@opencode/client/promise"
import { createKeyed, usePlugin, type ServerRef } from "@opencode/plugin/gui"
import { Quota } from "@opencode/schema/quota"
import { Button } from "@opencode/ui/button"
import { useI18n } from "@opencode/ui/context/i18n"
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { Loader } from "@opencode/ui/loader"
import { Option, Schema } from "effect"
import { createMemo, createSignal, For, type JSX, Match, onCleanup, Show, Switch, untrack } from "solid-js"
import type definition from "./index"
import {
  createQuotaState,
  formatResetDuration,
  QUOTA_LOAD_TIMEOUT_MS,
  selectQuotaView,
  transitionQuota,
  windowPace,
  type QuotaEffect,
  type QuotaEvent,
} from "./machine"

const RpcErrorReply = Schema.Struct({
  type: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
})

const decodeRpcError = Schema.decodeUnknownOption(RpcErrorReply)

export default function QuotaDialog(props: {
  server: () => ServerRef | undefined
  location: () => LocationRef | undefined
  currentProviderID?: () => string | undefined
  onSnapshot?: (serverID: string, snapshot: Quota.Snapshot) => void
}) {
  const ctx = usePlugin<typeof definition>()
  const i18n = useI18n()
  const [state, setState] = createSignal(createQuotaState())
  const running = new Map<number, () => void>()

  const targetKey = createMemo(() => {
    const srv = props.server()

    if (!srv) return ""

    const loc = props.location()

    return JSON.stringify([srv.id, loc?.directory ?? null, loc?.workspaceID ?? null])
  })

  const stop = (attempt: number) => {
    running.get(attempt)?.()
    running.delete(attempt)
  }

  const dispatch = (event: QuotaEvent) => {
    const prev = untrack(state)
    const next = transitionQuota(prev, event)

    if (next.state !== prev) setState(next.state)

    next.effects.forEach(runEffect)
  }

  const runEffect = (effect: QuotaEffect) => {
    if (effect.type === "cancel") {
      stop(effect.attempt)

      return
    }

    const attempt = effect.attempt
    const refresh = effect.refresh
    const controller = new AbortController()

    const timeout = setTimeout(() => {
      controller.abort()
      running.delete(attempt)
      dispatch({
        type: "failed",
        attempt,
        message: ctx.t("errorTitle"),
        transient: false,
      })
    }, QUOTA_LOAD_TIMEOUT_MS + effect.delayMs)

    const delayTimer =
      effect.delayMs > 0
        ? setTimeout(() => {
            startFetch()
          }, effect.delayMs)
        : undefined

    running.set(attempt, () => {
      controller.abort()
      clearTimeout(timeout)

      if (delayTimer !== undefined) clearTimeout(delayTimer)
    })

    function startFetch() {
      const srv = untrack(props.server)

      if (!srv) {
        clearTimeout(timeout)
        running.delete(attempt)
        dispatch({ type: "failed", attempt, message: ctx.t("noServer"), transient: false })

        return
      }

      const loc = untrack(props.location)
      const options = loc ? { location: loc, signal: controller.signal } : { signal: controller.signal }

      srv.client
        .rpc(Quota.Definition)
        .get({ refresh }, options)
        .then((snapshot) => {
          if (controller.signal.aborted) return

          clearTimeout(timeout)
          running.delete(attempt)
          props.onSnapshot?.(srv.id, snapshot)
          dispatch({ type: "loaded", attempt, snapshot })
        })
        .catch((cause) => {
          if (controller.signal.aborted) return

          clearTimeout(timeout)
          running.delete(attempt)

          const decoded = Option.getOrUndefined(decodeRpcError(cause))
          const transient = decoded?.type === "rpc.method_not_found" || decoded?.type === "rpc.unavailable"

          const message =
            cause instanceof Error && cause.message
              ? cause.message
              : decoded?.message && decoded.message !== ""
                ? decoded.message
                : ctx.t("errorTitle")

          dispatch({
            type: "failed",
            attempt,
            message,
            transient,
          })
        })
    }

    if (effect.delayMs === 0) startFetch()
  }

  // Synchronizes dialog fetches with the selected server/location identity.
  createKeyed(
    targetKey,
    (key) => {
      if (!key) {
        dispatch({ type: "failed", attempt: 0, message: ctx.t("noServer"), transient: false })

        return
      }

      dispatch({ type: "load", key, refresh: false })
    },
    { equals: (a, b) => a === b },
  )

  onCleanup(() => {
    for (const cancel of running.values()) cancel()

    running.clear()
  })

  const view = createMemo(() => selectQuotaView(state()))

  const timeFmt = createMemo(
    () =>
      new Intl.DateTimeFormat(i18n.locale(), {
        hour: "numeric",
        minute: "2-digit",
      }),
  )

  const formatTime = (ms: number) => timeFmt().format(new Date(ms))

  const orderedProviders = createMemo(() => {
    const current = view()

    if (current.status !== "ready") return []

    const activeID = normalizeProviderID(props.currentProviderID?.())

    return current.snapshot.providers.toSorted((a, b) => {
      const aActive = activeID !== undefined && a.providerID === activeID
      const bActive = activeID !== undefined && b.providerID === activeID

      if (aActive !== bActive) return aActive ? -1 : 1

      return 0
    })
  })

  const errorMessage = createMemo(() => {
    const current = view()

    if (current.status === "failed") return current.message

    return ctx.t("errorTitle")
  })

  const snapshotTime = createMemo(() => {
    const current = view()

    if (current.status === "ready") return current.snapshot.fetchedAt

    return Date.now()
  })

  const refreshNow = () => {
    const key = targetKey()

    if (!key) return

    dispatch({ type: "load", key, refresh: true })
  }

  const footerContent = () => {
    const current = view()

    if (current.status !== "ready") return undefined

    return (
      <>
        <span class="flex h-7 min-w-0 flex-1 items-center">
          <Line class="text-v2-text-text-faint">
            {ctx.t("updatedAt", { time: formatTime(current.snapshot.fetchedAt) })}
          </Line>
        </span>
        <Button
          variant="ghost"
          disabled={current.refreshing}
          class="text-v2-text-text-muted!"
          onClick={refreshNow}
        >
          {current.refreshing ? ctx.t("refreshing") : ctx.t("refresh")}
        </Button>
      </>
    )
  }

  return (
    <Dialog size="tall" fit>
      <div data-component="quota-dialog" class="flex min-h-0 flex-1 flex-col self-stretch overflow-hidden">
        <DialogHeader>
          <DialogTitleGroup title={ctx.t("title")} />
        </DialogHeader>
        <DialogBody>
          <Switch>
            <Match when={view().status === "loading"}>
              <div class="flex min-h-[140px] items-center justify-center px-4 pb-4">
                <Loader />
              </div>
            </Match>
            <Match when={view().status === "failed"}>
              <div class="flex min-h-[140px] flex-col items-center justify-center gap-3 px-4 pb-4 text-center">
                <span class="text-[13px] leading-text-compact font-[440] tracking-[-0.04px] text-v2-text-text-muted">
                  {errorMessage()}
                </span>
                <Button variant="neutral" onClick={refreshNow}>
                  {ctx.t("retry")}
                </Button>
              </div>
            </Match>
            <Match when={view().status === "ready"}>
              <Show
                when={orderedProviders().length > 0}
                fallback={
                  <div class="flex flex-col px-3 pb-2">
                    <Panel gap={8}>
                      <div class="flex flex-col gap-1 self-stretch px-4">
                        <Line class="font-[530] text-v2-text-text-base">{ctx.t("emptyTitle")}</Line>
                        <p class="m-0 text-[13px] leading-text-base font-[440] tracking-[-0.04px] text-v2-text-text-muted">
                          {ctx.t("emptyBody")}
                        </p>
                      </div>
                    </Panel>
                  </div>
                }
              >
                <div class="flex flex-col gap-4 pb-1">
                  <For each={orderedProviders()}>
                    {(provider) => (
                      <ProviderSection
                        entry={provider}
                        active={normalizeProviderID(props.currentProviderID?.()) === provider.providerID}
                        nowMs={snapshotTime()}
                      />
                    )}
                  </For>
                </div>
              </Show>
            </Match>
          </Switch>
        </DialogBody>
        <Show when={footerContent()}>
          {(footer) => <DialogFooter>{footer()}</DialogFooter>}
        </Show>
      </div>
    </Dialog>
  )
}

function ProviderSection(props: { entry: Quota.ProviderEntry; active: boolean; nowMs: number }) {
  const ctx = usePlugin<typeof definition>()

  return (
    <div class="flex flex-col gap-2.5">
      <div class="flex items-center gap-2 pr-5 pl-4">
        <Line class="font-[530] text-v2-text-text-base">{props.entry.name}</Line>
        <Show when={props.active}>
          <span class="flex h-4 items-center rounded-[2px] bg-v2-background-bg-layer-03 px-1.5 text-[11px] leading-text-tight font-[530] tracking-[0.05px] text-v2-text-text-muted">
            {ctx.t("activeBadge")}
          </span>
        </Show>
      </div>
      <div class="flex flex-col gap-2.5 px-3">
        <For each={props.entry.groups}>
          {(group) => <GroupCard group={group} nowMs={props.nowMs} />}
        </For>
      </div>
    </div>
  )
}

function GroupCard(props: { group: Quota.Group; nowMs: number }) {
  const ctx = usePlugin<typeof definition>()

  return (
    <Panel>
      <Show when={props.group.title || props.group.plan}>
        <div class="flex items-center justify-between gap-2 px-4">
          <Line class="font-[530] text-v2-text-text-muted">{props.group.title ?? ""}</Line>
          <Show when={props.group.plan}>
            {(plan) => (
              <span class="flex h-4 shrink-0 items-center rounded-[2px] bg-v2-background-bg-layer-03 px-1.5 text-[11px] leading-text-tight font-[530] tracking-[0.05px] text-v2-text-text-muted uppercase">
                {plan()}
              </span>
            )}
          </Show>
        </div>
      </Show>
      <Show when={props.group.windows.length > 0}>
        <For each={props.group.windows}>
          {(win, index) => (
            <>
              <Show when={index() > 0}>
                <Divider />
              </Show>
              <WindowRow window={win} nowMs={props.nowMs} />
            </>
          )}
        </For>
      </Show>
      <Show when={props.group.note}>
        {(note) => (
          <div class="px-4">
            <p class="m-0 whitespace-pre-line text-[13px] leading-text-base font-[440] tracking-[-0.04px] text-v2-text-text-muted">
              {note()}
            </p>
          </div>
        )}
      </Show>
      <Show when={props.group.error}>
        {(err) => (
          <div class="px-4">
            <p class="m-0 text-[13px] leading-text-base font-[440] tracking-[-0.04px] text-[var(--quota-reached)]">
              {err()}
            </p>
          </div>
        )}
      </Show>
      <Show when={props.group.windows.length === 0 && !props.group.note && !props.group.error}>
        <div class="px-4">
          <p class="m-0 text-[13px] leading-text-base font-[440] tracking-[-0.04px] text-v2-text-text-muted">
            {ctx.t("usedPercent", { percent: 0 })}
          </p>
        </div>
      </Show>
    </Panel>
  )
}

function WindowRow(props: { window: Quota.Window; nowMs: number }) {
  const ctx = usePlugin<typeof definition>()

  const statusLabel = () => {
    if (props.window.limited) return ctx.t("limited")

    return props.window.remainingText ?? ctx.t("usedPercent", { percent: Math.round(props.window.usedPercent) })
  }

  const secondaryLabel = () => {
    const parts: string[] = []

    if (props.window.detailText) {
      parts.push(props.window.detailText)
    }

    if (props.window.resetsAt !== undefined) {
      parts.push(ctx.t("resetsIn", { duration: formatResetDuration(props.window.resetsAt, props.nowMs) }))
    }

    return parts.join(" · ")
  }

  const reached = () => props.window.limited || props.window.usedPercent >= 95
  const warn = () => !reached() && props.window.usedPercent >= 80
  const pace = createMemo(() => windowPace(props.window, props.nowMs))

  const paceLabel = (deltaPoints: number) => {
    if (Math.abs(deltaPoints) <= 2) return ctx.t("paceEven")

    if (deltaPoints > 0) return ctx.t("paceOver", { points: deltaPoints })

    return ctx.t("paceUnder", { points: -deltaPoints })
  }

  return (
    <div class="flex flex-col gap-2.5 self-stretch px-4">
      <div class="flex items-center justify-between gap-3 self-stretch">
        <Line class="shrink-0 font-[530] text-v2-text-text-base">{props.window.label}</Line>
        <div class="flex min-w-0 items-center justify-end gap-1.5">
          <Line
            class={`shrink-0 font-[530] tabular-nums ${
              reached() ? "text-[var(--quota-reached)]" : "text-v2-text-text-base"
            }`}
          >
            {statusLabel()}
          </Line>
          <Show when={secondaryLabel() !== ""}>
            <svg width="3" height="3" viewBox="0 0 3 3" aria-hidden="true" class="shrink-0 text-v2-icon-icon-muted">
              <circle cx="1.5" cy="1.5" r="0.5625" fill="currentColor" />
            </svg>
            <Line class="tabular-nums text-v2-text-text-muted">{secondaryLabel()}</Line>
          </Show>
        </div>
      </div>
      <Track
        fill={props.window.usedPercent / 100}
        marker={pace()?.elapsed}
        markerLabel={ctx.t("paceMarker")}
        reached={reached()}
        warn={warn()}
      />
      <Show when={pace()}>
        {(current) => (
          <div class="-mt-1 flex items-center justify-between gap-3 self-stretch">
            <Line class="text-v2-text-text-faint tabular-nums">
              {ctx.t("elapsedPercent", { percent: current().elapsedPercent })}
            </Line>
            <Line
              class={`shrink-0 tabular-nums ${
                current().deltaPoints >= 10 ? "text-[var(--quota-warn)]" : "text-v2-text-text-muted"
              }`}
            >
              {paceLabel(current().deltaPoints)}
            </Line>
          </div>
        )}
      </Show>
    </div>
  )
}

function Panel(props: { gap?: 8 | 16; children: JSX.Element }) {
  return (
    <div
      class="flex flex-col self-stretch rounded-lg border-[0.5px] border-v2-border-border-base bg-v2-background-bg-base py-3.5"
      classList={{ "gap-2": props.gap === 8, "gap-3.5": props.gap !== 8 }}
    >
      {props.children}
    </div>
  )
}

function Divider() {
  return <div class="h-[0.5px] shrink-0 self-stretch bg-v2-border-border-base" />
}

function Line(props: { class?: string; children: JSX.Element }) {
  return (
    <span
      class={`min-w-0 truncate text-[13px] leading-text-compact font-[440] tracking-[-0.04px] ${props.class ?? ""}`}
    >
      {props.children}
    </span>
  )
}

function Track(props: { fill: number; marker?: number; markerLabel: string; reached: boolean; warn: boolean }) {
  return (
    <div class="relative flex items-center self-stretch">
      <div
        class="flex h-2 flex-1 items-center overflow-hidden rounded-[2px] bg-v2-background-bg-layer-03"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(Math.max(0, Math.min(1, props.fill)) * 100)}
      >
        <div
          class="h-2"
          classList={{
            "bg-v2-background-bg-inverse": !props.reached && !props.warn,
            "bg-[var(--quota-warn)]": props.warn,
            "bg-[var(--quota-reached)]": props.reached,
          }}
          style={{ width: `${Math.max(0, Math.min(1, props.fill)) * 100}%` }}
        />
      </div>
      {/* Where usage would sit if it were spread evenly across the window. */}
      <Show when={props.marker}>
        {(marker) => (
          <div
            class="pointer-events-none absolute -top-[3px] h-3.5 w-[2px] -translate-x-1/2 rounded-[1px] bg-v2-icon-icon-accent"
            title={props.markerLabel}
            aria-hidden="true"
            style={{ left: `${marker() * 100}%` }}
          />
        )}
      </Show>
    </div>
  )
}

function normalizeProviderID(providerID: string | undefined) {
  if (providerID === "opencode-go") return "opencode"

  return providerID
}
