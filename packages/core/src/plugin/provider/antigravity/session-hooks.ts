export * as AntigravitySessionHooks from "./session-hooks.js"

import type { SystemPart } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Option, Schema } from "effect"
import { AntigravityLanguageModel } from "./language-model/antigravity-language-model.js"
import { AntigravityProvider } from "./provider.js"

const InstructionsMetadata = Schema.Struct({
  experimental: Schema.Struct({
    instructions: Schema.Array(Schema.Struct({ key: Schema.String, text: Schema.String })),
  }),
})

// Antigravity supplies its own date and environment metadata.
const SUPPLIED_BY_ANTIGRAVITY = new Set(["core/date", "core/environment"])

/**
 * Tell the language model what each request is for, which agent runs it, and which OpenCode
 * instructions and agent role apply to primary conversations.
 *
 * A title or a summary must not continue the session's conversation with the CLI, and the agent's
 * permission requests are checked against the rules of the OpenCode agent that runs the turn.
 */
export const register = Effect.fn("AntigravitySessionHooks.register")(function* (ctx: Context) {
  yield* ctx.session.hook(
    "context",
    (event) =>
      Effect.gen(function* () {
        const agent = yield* ctx.agent.get({ agentID: event.agent }).pipe(Effect.option)
        event.options[AntigravityLanguageModel.AGENT_OPTION] =
          Option.isSome(agent) ? (agent.value.data.system ?? "") : ""
        event.options[AntigravityLanguageModel.INSTRUCTIONS_OPTION] = collectInstructions(event.system)
      }),
    { providerID: AntigravityProvider.ID },
  )
  yield* ctx.session.hook(
    "model.request",
    (event) =>
      Effect.sync(() => {
        event.headers[AntigravityLanguageModel.KIND_HEADER] = event.kind
        event.headers[AntigravityLanguageModel.AGENT_HEADER] = event.agent
      }),
    { providerID: AntigravityProvider.ID },
  )
  // The CLI retries its own API failures, and replaying a turn would run the agent's tools again.
  yield* ctx.session.hook(
    "retry",
    (event) =>
      Effect.sync(() => {
        event.decision = { retry: false }
      }),
    { providerID: AntigravityProvider.ID },
  )
})

/**
 * OpenCode's instructions as keyed entries, so the language model can tell the user's own rules from long
 * catalogs when it has to fit them into Antigravity's system prompt. A plugin's raw system part is keyed `plugin`.
 */
export function collectInstructions(system: ReadonlyArray<SystemPart>): AntigravityLanguageModel.InstructionEntry[] {
  return system.slice(1).flatMap((part) => {
    const metadata = Schema.decodeUnknownOption(InstructionsMetadata)(part.metadata)
    if (Option.isNone(metadata)) return [{ key: "plugin", text: part.text }]
    return metadata.value.experimental.instructions
      .filter((source) => !SUPPLIED_BY_ANTIGRAVITY.has(source.key))
      .map((source) => ({ key: source.key, text: source.text }))
  })
}
