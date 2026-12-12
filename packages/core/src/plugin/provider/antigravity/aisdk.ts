export * as AntigravityAISDK from "./aisdk.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import type { AntigravitySession } from "./antigravity/session.js"
import { AntigravityLanguageModel } from "./language-model/antigravity-language-model.js"
import { AntigravityProvider } from "./provider.js"

export const register = Effect.fn("AntigravityAISDK.register")(function* (
  ctx: Context,
  session: AntigravitySession.Interface,
) {
  // Route language-model warnings (such as an over-cap system prompt trim) through OpenCode's own logger.
  const runFork = Effect.runForkWith(yield* Effect.context())
  const warn: AntigravityLanguageModel.Warn = (message, fields) => void runFork(Effect.logWarning(message, fields))
  yield* ctx.aisdk.hook(
    "sdk",
    (evt) =>
      Effect.sync(() => {
        if (evt.package !== AntigravityProvider.PACKAGE) return
        evt.sdk = {
          languageModel: (modelID: string) =>
            new AntigravityLanguageModel.Model(modelID, {
              run: session.run,
              warn,
            }),
        }
      }),
    { providerID: AntigravityProvider.ID },
  )
})
