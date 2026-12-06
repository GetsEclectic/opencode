export * as SessionSendTool from "./session-send.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { SessionInbox } from "@opencode/schema/session-inbox"
import { Effect, Schema } from "effect"
import { Flag } from "../../flag.js"
import { Session } from "../../session.js"
import { SessionMessage } from "../../session/message.js"
import { toolFailure } from "../runtime.js"

/** Message metadata key naming the session that relayed a message, so clients can tell it from one the user typed. */
export const METADATA_KEY = "relayedFrom"

export const Input = Schema.Struct({
  sessionID: Session.ID.annotate({ description: "The session to send the message to." }),
  text: Schema.String.check(Schema.isMinLength(1)).annotate({ description: "The message to send." }),
  resume: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Start the session's agent if it is idle (default true). false only queues the message; it is delivered the next time the session runs.",
  }),
  delivery: Schema.optionalKey(SessionInbox.Delivery),
  id: Schema.optionalKey(SessionMessage.ID).annotate({
    description:
      "Message ID for safe retries: sending the same ID again returns the original message instead of adding a second one.",
  }),
})

export const Output = Schema.Struct({
  sessionID: Session.ID,
  messageID: SessionMessage.ID,
})

export const header = (from: { readonly id: Session.ID; readonly title?: string }) =>
  from.title ? `From session "${from.title}" (${from.id}):` : `From session ${from.id}:`

export const Plugin = {
  id: "opencode.tool.session-send",
  effect: Effect.fn("SessionSendTool.Plugin")(function* (ctx: Context) {
    const sessions = yield* Session.Service
    const flags = yield* Flag.Service

    yield* ctx.tool
      .transform((editor) => {
        if (!flags.current().full_codemode.enabled) return
        editor.add({
          name: "send",
          description:
            'Send a user-role message into another session, any session rather than only your own subagents, and wake it unless resume is false. The message starts with a "From session <title> (<id>):" line so the recipient knows another session relayed it. Use it only when the user asked for the relay or the target session is part of the same work. Returns the queued message ID once it is queued, not the reply: read the reply later with opencode.session.read.',
          input: Input,
          output: Output,
          options: { namespace: "opencode.session", codemode: true },
          execute: (input, context) =>
            Effect.gen(function* () {
              if (!input.text.trim()) return yield* new ToolFailure({ message: "Message text must not be empty" })
              if (input.sessionID === context.sessionID)
                return yield* new ToolFailure({ message: "A session can't send a message to itself" })
              yield* sessions.get(input.sessionID)
              const from = yield* sessions.get(context.sessionID)
              const message = yield* sessions.prompt({
                sessionID: input.sessionID,
                text: `${header(from)}\n\n${input.text}`,
                metadata: { [METADATA_KEY]: { sessionID: from.id, ...(from.title ? { title: from.title } : {}) } },
                ...(input.id === undefined ? {} : { id: input.id }),
                ...(input.delivery === undefined ? {} : { delivery: input.delivery }),
                ...(input.resume === undefined ? {} : { resume: input.resume }),
              })
              return {
                output: { sessionID: input.sessionID, messageID: message.id },
                content:
                  input.resume === false
                    ? `Queued message ${message.id} in session ${input.sessionID}; it is delivered the next time that session runs.`
                    : `Sent message ${message.id} to session ${input.sessionID}.`,
              }
            }).pipe(Effect.mapError(toolFailure(`Unable to send a message to session ${input.sessionID}`))),
        })
      })
      .pipe(Effect.orDie)
  }),
}
