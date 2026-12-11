import {
  Command,
  createKeyed,
  Slot,
  Style,
  usePlugin,
  type MountedSession,
  type Plugin,
  type ServerRef,
} from "@opencode/plugin/gui"
import { onIdle } from "@opencode/plugin/gui/builtin"
import { Quota } from "@opencode/schema/quota"
import { Button } from "@opencode/ui/button"
import { Tooltip } from "@opencode/ui/tooltip"
import { createMemo, lazy, onCleanup, Show, Suspense } from "solid-js"
import { createStore } from "solid-js/store"
import type definition from "./index"
import { primaryProviderWindow } from "./machine"
import styles from "./quota.css?inline"

const setup: Plugin.Setup<typeof definition> = (ctx) => {
  const QuotaDialog = lazy(() => import("./dialog"))
  onCleanup(onIdle(() => void QuotaDialog.preload()))

  const [snapshots, setSnapshots] = createStore<Record<string, Quota.Snapshot | undefined>>({})

  const recordSnapshot = (serverID: string, snapshot: Quota.Snapshot) => {
    setSnapshots(serverID, snapshot)
  }

  const resolveServer = (): ServerRef | undefined => {
    const activeSession = ctx.sessions.current()

    if (activeSession) return activeSession.server

    const refs = ctx.servers
      .list()
      .map((id) => ctx.servers.get(id))
      .filter((item): item is ServerRef => item !== undefined)

    return refs.find((item) => item.connected) ?? refs[0]
  }

  const sessionProviderID = (session: MountedSession | undefined): string | undefined => {
    if (!session?.id) return undefined

    const info = session.server.data.session.get(session.id)

    if (info?.model?.providerID) return info.model.providerID

    const messages = session.server.data.session.message.list(session.id)

    return messages.findLast((item) => item.type === "assistant")?.model?.providerID
  }

  const openQuotaDialog = (session?: MountedSession) => {
    ctx.dialogs.open(() => (
      <Suspense>
        <QuotaDialog
          server={() => session?.server ?? resolveServer()}
          location={() => session?.location ?? ctx.sessions.current()?.location}
          currentProviderID={() => sessionProviderID(session ?? ctx.sessions.current())}
          onSnapshot={recordSnapshot}
        />
      </Suspense>
    ))
  }

  ctx.add(Style, styles)

  ctx.add(
    Command,
    (): Command => ({
      id: "view",
      title: ctx.t("commandTitle"),
      description: ctx.t("commandDescription"),
      keywords: "quota usage limits rate allowance claude openai codex antigravity copilot opencode gemini google",
      section: "general",
      featured: true,
      slash: { name: "quota" },
      run: () => openQuotaDialog(),
    }),
  )

  ctx.add(Slot, {
    at: "session.header",
    order: 9,
    render: (input) => (
      <SessionQuotaTrigger
        session={input.session}
        active={input.active}
        compact={input.compact}
        snapshot={() => snapshots[input.session.server.id]}
        onSnapshot={recordSnapshot}
        onOpen={() => openQuotaDialog(input.session)}
      />
    ),
  })
}

function SessionQuotaTrigger(props: {
  session: MountedSession
  active: boolean
  compact: boolean
  snapshot: () => Quota.Snapshot | undefined
  onSnapshot: (serverID: string, snapshot: Quota.Snapshot) => void
  onOpen: () => void
}) {
  const ctx = usePlugin<typeof definition>()

  const sourceKey = createMemo(() => {
    if (!props.active || !props.session.server.connected) return ""

    return `${props.session.server.id}\n${props.session.location?.directory ?? ""}`
  })

  // Loads the server's cached provider quota snapshot when an active session mounts, and subscribes to live updates.
  createKeyed(
    sourceKey,
    (key) => {
      if (!key) return

      const srv = props.session.server
      const loc = props.session.location
      const controller = new AbortController()
      const options = loc ? { location: loc, signal: controller.signal } : { signal: controller.signal }

      const unsub = srv.client.rpc(Quota.Definition).events.on("updated", (event) => {
        props.onSnapshot(srv.id, event.data)
      })

      void srv.client
        .rpc(Quota.Definition)
        .get({}, options)
        .then((snap) => {
          if (!controller.signal.aborted) props.onSnapshot(srv.id, snap)
        })
        .catch(() => undefined)

      onCleanup(() => {
        controller.abort()
        unsub()
      })
    },
    { equals: (a, b) => a === b },
  )

  const activeProviderID = createMemo(() => {
    if (!props.session.id) return undefined

    const info = props.session.server.data.session.get(props.session.id)

    if (info?.model?.providerID) return info.model.providerID

    const messages = props.session.server.data.session.message.list(props.session.id)

    return messages.findLast((item) => item.type === "assistant")?.model?.providerID
  })

  const primary = createMemo(() => primaryProviderWindow(props.snapshot(), activeProviderID()))

  const tooltip = createMemo(() => {
    const current = primary()

    if (!current) return ctx.t("headerTooltip")

    const summary = current.window.remainingText ?? `${Math.round(current.window.usedPercent)}% used`

    return `${current.providerName} (${current.window.label}): ${summary}`
  })

  const danger = createMemo(() => {
    const current = primary()

    return current !== undefined && (current.window.limited || current.window.usedPercent >= 95)
  })

  const badgeText = createMemo(() => {
    const current = primary()

    if (!current) return undefined

    const left = Math.max(0, 100 - Math.round(current.window.usedPercent))

    return `${left}%`
  })

  return (
    <Tooltip value={tooltip()} placement="bottom">
      <Button
        type="button"
        variant="ghost-muted"
        class="group shrink-0"
        style={{
          padding: props.compact ? "0 6px" : "0 8px",
          color: danger() ? "var(--v2-state-fg-danger)" : "var(--v2-text-text-faint)",
        }}
        aria-label={tooltip()}
        onClick={props.onOpen}
      >
        <span class="flex items-center gap-1.5">
          <ctx.ui.Icon name={ctx.icons.meter} size="small" />
          <Show when={!props.compact && badgeText()}>
            {(label) => <span class="text-12-regular tabular-nums">{label()}</span>}
          </Show>
        </span>
      </Button>
    </Tooltip>
  )
}

export default setup
