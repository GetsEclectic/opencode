import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { Tool } from "@opencode/core/tool"
import { SessionSendTool } from "@opencode/core/tool/plugin/session-send"
import { Document, Event, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { drain } from "./lib/clock"
import { testEffect } from "./lib/effect"
import { executeTool, toolIdentity } from "./lib/tool"
import { makePluginTestLayer } from "./plugin/fixture"

const wakeCalls: Session.ID[] = []
const execution = Layer.succeed(
  SessionExecution.Service,
  SessionExecution.Service.of({
    active: Effect.sync(() => new Set<Session.ID>()),
    isActive: () => Effect.succeed(false),
    resume: () => Effect.void,
    interrupt: () => Effect.succeed(false),
    wake: (sessionID) =>
      Effect.sync(() => {
        wakeCalls.push(sessionID)
      }),
    awaitIdle: () => Effect.void,
  }),
)

const it = testEffect(makePluginTestLayer(undefined, undefined, [SessionExecution.node.replace(execution)]))

const setup = Effect.gen(function* () {
  const config = yield* Config.Test
  const bus = yield* Bus.Service
  const plugins = yield* Plugin.Service
  const sessions = yield* Session.Service
  const location = yield* Location.Service
  yield* config.setEntries([
    new Document({
      type: "document",
      info: new Info({ experimental: new ConfigExperimental.Info({ full_codemode: true }) }),
    }),
  ])
  yield* bus.publish(Event.Updated, {})
  yield* drain
  yield* SessionSendTool.Plugin.effect(yield* PluginHost.make(plugins, "test"))
  const ref = Location.Ref.make({ directory: location.directory })
  const caller = yield* sessions.create({ location: ref, title: "Caller work" })
  const target = yield* sessions.create({ location: ref, title: "Target work" })
  wakeCalls.length = 0
  return { caller, target, tools: yield* Tool.Service }
})

const send = (registry: Tool.Interface, sessionID: Session.ID, input: Record<string, unknown>) =>
  executeTool(registry, {
    sessionID,
    ...toolIdentity,
    call: {
      type: "tool-call",
      id: `call-${JSON.stringify(input)}`,
      name: "execute",
      input: { code: `return await tools.opencode.session.send(${JSON.stringify(input)})` },
    },
  }).pipe(
    Effect.map((result) => ({
      ...result,
      text: result.content?.[0]?.type === "text" ? result.content[0].text : "",
    })),
  )

const admitted = (id: SessionMessage.ID) => Database.Service.use(({ db }) => SessionInbox.find(db, id))

describe("SessionSendTool", () => {
  it.effect("sends a tagged user message into another session and wakes it", () =>
    Effect.gen(function* () {
      const { caller, target, tools } = yield* setup
      const result = yield* send(tools, caller.id, { sessionID: target.id, text: "Please rebase onto dev." })
      expect(result.status).toBe("completed")
      const output = JSON.parse(result.text)
      expect(output.sessionID).toBe(target.id)
      expect(yield* admitted(output.messageID)).toMatchObject({
        id: output.messageID,
        sessionID: target.id,
        type: "user",
        payload: {
          text: `From session "Caller work" (${caller.id}):\n\nPlease rebase onto dev.`,
          metadata: { [SessionSendTool.METADATA_KEY]: { sessionID: caller.id, title: "Caller work" } },
        },
        delivery: "steer",
      })
      expect(wakeCalls).toEqual([target.id])

      // The same id is a safe retry: it returns the original message.
      const again = yield* send(tools, caller.id, {
        sessionID: target.id,
        text: "Please rebase onto dev.",
        id: output.messageID,
      })
      expect(JSON.parse(again.text).messageID).toBe(output.messageID)
    }),
  )

  it.effect("queues without starting the session when resume is false", () =>
    Effect.gen(function* () {
      const { caller, target, tools } = yield* setup
      const result = yield* send(tools, caller.id, {
        sessionID: target.id,
        text: "For your next run.",
        resume: false,
        delivery: "queue",
      })
      expect(result.status).toBe("completed")
      const { messageID } = JSON.parse(result.text)
      expect(yield* admitted(messageID)).toMatchObject({ sessionID: target.id, delivery: "queue" })
      expect(wakeCalls).toEqual([])
    }),
  )

  it.effect("refuses to send to the caller's own session", () =>
    Effect.gen(function* () {
      const { caller, tools } = yield* setup
      const result = yield* send(tools, caller.id, { sessionID: caller.id, text: "hello me" })
      expect(result.text).toContain("can't send a message to itself")
      expect(wakeCalls).toEqual([])
    }),
  )

  it.effect("fails for an unknown session", () =>
    Effect.gen(function* () {
      const { caller, tools } = yield* setup
      const result = yield* send(tools, caller.id, { sessionID: "ses_missing", text: "anyone there?" })
      expect(result.text).toContain("Unable to send a message to session ses_missing")
      expect(wakeCalls).toEqual([])
    }),
  )
})
