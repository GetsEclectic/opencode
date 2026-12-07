import { define } from "@opencode/plugin/effect/plugin"
import type { AssertInput } from "@opencode/plugin/permission"
import { Effect, Exit, Option, Schema, Stream } from "effect"
import { Agent } from "../../../agent.js"
import { Config } from "../../../config.js"
import { Environment } from "../../../environment/index.js"
import { Job } from "../../../job.js"
import { Location } from "../../../location.js"
import { Model } from "../../../model.js"
import { Permission } from "../../../permission.js"
import { Session } from "../../../session.js"
import { SessionSchema } from "../../../session/schema.js"
import { SubagentDepth } from "../../../session/subagent-depth.js"
import { SubagentJob } from "../../../session/subagent-job.js"
import { SubagentTool } from "../../../tool/plugin/subagent.js"
import { which } from "../../../util/which.js"
import type { PluginInternal } from "../../internal.js"
import { AntigravityAISDK } from "./aisdk.js"
import { AntigravityACP } from "./antigravity/acp.js"
import { AntigravitySession } from "./antigravity/session.js"
import { AntigravityProvider } from "./provider.js"
import { AntigravitySessionHooks } from "./session-hooks.js"

export const ID = "opencode.provider.antigravity"

export function makeSubagentBridge(
  services: SubagentTool.InvokeServices,
  run: <A, E>(effect: Effect.Effect<A, E, never>) => Promise<A>,
): AntigravityACP.SubagentBridge {
  const decodeSessionID = Schema.decodeUnknownOption(SessionSchema.ID)
  const decodeAgentID = Schema.decodeUnknownOption(Agent.ID)
  return {
    describe: (sessionID, callerAgent) =>
      run(
        Effect.gen(function* () {
          const id = decodeSessionID(sessionID)
          if (Option.isNone(id)) return undefined
          const parent = yield* services.sessions.get(id.value).pipe(Effect.option)
          if (Option.isNone(parent)) return undefined
          const limit = yield* SubagentDepth.reached(parent.value, services.sessions, services.config).pipe(
            Effect.orElseSucceed(() => 0),
          )
          if (limit !== undefined) return undefined
          const available = yield* SubagentTool.listAvailable(services.agents, callerAgent ?? parent.value.agent ?? "build")
          if (available.length === 0) return undefined
          const listing = SubagentTool.describeAvailable(available)
          return {
            description: [SubagentTool.description, "", listing].join("\n"),
            systemPromptAppend: [
              `You are running inside OpenCode, which exposes the \`${AntigravityACP.ACP_SUBAGENT_TOOL}\` tool (\`subagent\` on the \`opencode\` MCP server).`,
              `Prefer \`${AntigravityACP.ACP_SUBAGENT_TOOL}\` over built-in \`invoke_subagent\` whenever delegating to one of OpenCode's configured agents below: it spawns an OpenCode child session on that agent's configured model/provider, returns immediately with a sessionID, and delivers \`<background-result kind="subagent">\` when the child finishes.`,
              "Do not sleep, poll, or wait in a loop for an OpenCode subagent; continue non-overlapping work or end your turn and wait for `<background-result kind=\"subagent\">`.",
              "",
              listing,
            ].join("\n"),
          }
        }).pipe(Effect.orElseSucceed(() => undefined)),
      ),
    call: (sessionID, callerAgent, input) =>
      run(
        Effect.gen(function* () {
          const parentID = decodeSessionID(sessionID)
          if (Option.isNone(parentID)) return { text: `Invalid parent session ID: ${sessionID}`, isError: true }
          const existingID = input.sessionID === undefined ? undefined : decodeSessionID(input.sessionID)
          if (input.sessionID !== undefined && Option.isNone(existingID!))
            return { text: `Invalid subagent sessionID: ${input.sessionID}`, isError: true }
          const agentID = callerAgent === undefined ? undefined : decodeAgentID(callerAgent)
          const outcome = yield* SubagentTool.invoke(
            services,
            {
              agent: input.agent,
              description: input.description,
              prompt: input.prompt,
              ...(input.model !== undefined ? { model: input.model } : {}),
              ...(existingID && Option.isSome(existingID) ? { sessionID: existingID.value } : {}),
            },
            {
              sessionID: parentID.value,
              ...(agentID && Option.isSome(agentID) ? { agent: agentID.value } : {}),
            },
          ).pipe(Effect.result)
          if (outcome._tag === "Failure") {
            return { text: outcome.failure.message, isError: true }
          }
          return { text: outcome.success.output }
        }),
      ),
  }
}

export const make = define({
  id: ID,
  effect: Effect.fn("Antigravity.Plugin")(function* (ctx) {
    // The Antigravity CLI runs locally, so skip it where opencode cannot start local programs.
    const environment = yield* Effect.serviceOption(Environment.Service)
    const location = yield* Effect.serviceOption(Location.Service)
    if (Option.isSome(location) && location.value.workspaceID !== undefined) return
    if (Option.isSome(environment) && !environment.value.local) return

    const context = yield* Effect.context<never>()
    const run = Effect.runPromiseWith(context)
    const sessions = yield* Effect.serviceOption(Session.Service)
    const jobs = yield* Effect.serviceOption(Job.Service)
    const agents = yield* Effect.serviceOption(Agent.Service)
    const config = yield* Effect.serviceOption(Config.Service)
    const permission = yield* Effect.serviceOption(Permission.Service)
    const models = yield* Effect.serviceOption(Model.Service)
    const subagents = yield* Effect.serviceOption(SubagentJob.Service)
    const subagent =
      Option.isSome(sessions) &&
      Option.isSome(jobs) &&
      Option.isSome(agents) &&
      Option.isSome(config) &&
      Option.isSome(permission) &&
      Option.isSome(models) &&
      Option.isSome(subagents)
        ? makeSubagentBridge(
            {
              sessions: sessions.value,
              jobs: jobs.value,
              agents: agents.value,
              config: config.value,
              permission: permission.value,
              models: models.value,
              subagents: subagents.value,
            },
            run,
          )
        : undefined
    const known = AntigravityProvider.groups(yield* AntigravityProvider.cached(ctx))
    const session = AntigravitySession.make({
      directory: ctx.location.directory,
      initial: known,
      assert: (check) =>
        run(Effect.exit(ctx.permission.assert(check as AssertInput))).then(Exit.isSuccess, () => false),
      subagent,
      onModels: (groups) =>
        void run(
          Effect.gen(function* () {
            yield* AntigravityProvider.remember(ctx, groups)
            yield* ctx.provider.reload()
          }).pipe(Effect.catchCause((cause) => Effect.logWarning("Antigravity: could not update the models", cause))),
        ),
    })
    yield* Effect.addFinalizer(() => Effect.promise(() => session.close()))

    yield* AntigravityProvider.register(ctx, session.groups)
    yield* AntigravityAISDK.register(ctx, session)
    yield* AntigravitySessionHooks.register(ctx)
    yield* ctx.event.subscribe({ types: ["session.deleted"] }).pipe(
      Stream.runForEach((event) => Effect.promise(() => session.remove(event.data.sessionID))),
      Effect.forkScoped({ startImmediately: true }),
    )

    // With a cached model list the CLI waits for the first turn. Without one it is asked now, and only
    // when it is installed, so a machine without it logs nothing.
    if (known.length > 0 || !which("agy")) return
    yield* Effect.tryPromise(() => session.refresh()).pipe(
      Effect.catch((error) => Effect.logWarning("Antigravity: could not list the models", error)),
      Effect.forkScoped,
    )
  }),
} satisfies PluginInternal.InternalPlugin)

export const AntigravityPlugin = make
