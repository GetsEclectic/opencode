export * as SessionContext from "./context.js"

import { Model } from "../model.js"
import { Provider } from "@opencode/schema/provider"
import { Permission } from "../permission.js"
import { Context, Effect, Layer } from "effect"
import { Agent } from "../agent.js"
import type { SessionRequestKind } from "@opencode/plugin/effect/session"
import { CodeModeAgents } from "../codemode/agents.js"
import { CodeModeApi } from "../codemode/api.js"
import { CodeModeInstructions } from "../codemode/instructions.js"
import { CodeModeTool } from "../codemode/tool.js"
import { Database } from "../database/database.js"
import { Environment } from "../environment/index.js"
import { FileAccess } from "../file-access.js"
import { FileMutation } from "../file-mutation.js"
import { FileWrite } from "../file-write.js"
import { Flag } from "../flag.js"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { InstructionDiscovery } from "../instruction-discovery.js"
import { Instructions } from "../instructions/index.js"
import { AgentInstructions } from "../instructions/agent.js"
import { InstructionBuiltIns } from "../instructions/builtins.js"
import { Location } from "../location.js"
import { MachineInstructions } from "../machine/instructions.js"
import { Environments } from "../environments.js"
import { McpInstructions } from "../mcp/instructions.js"
import { McpTool } from "../tool/mcp.js"
import { ReferenceInstructions } from "../reference/instructions.js"
import { SkillInstructions } from "../skill/instructions.js"
import { Tool } from "../tool.js"
import { modelTools } from "../tool/model-policy.js"
import { WebSearch } from "../websearch.js"
import { SessionCwd } from "./cwd.js"
import { SessionCwdInstructions } from "./cwd-instructions.js"
import { AgentNotFoundError } from "./error.js"
import { SessionHistory } from "./history.js"
import { InstructionEntry } from "./instruction-entry.js"
import { SessionMessage } from "./message.js"
import { SessionModelRequest } from "./model-request.js"
import { SessionRunnerModel } from "./runner/model.js"
import { SessionSchema } from "./schema.js"
import { SessionStore } from "./store.js"
import { ThinkingSignature } from "./thinking-signature.js"

export interface Selection {
  readonly session: SessionSchema.Info
  readonly agent: Agent.Selection & { readonly info: Agent.Info }
  readonly instructions: Instructions.List
  readonly tools: Tool.Snapshot
}

export interface Loaded {
  readonly session: SessionSchema.Info
  readonly agent: Agent.Selection & { readonly info: Agent.Info }
  readonly model: SessionRunnerModel.Resolved
  readonly initial: ReadonlyArray<Instructions.Rendered>
  readonly messages: ReadonlyArray<SessionMessage.Info>
  readonly tools: Tool.Snapshot
}

/**
 * Resolves model-request state in two phases: `select` fixes the Session,
 * agent, instruction sources, and tool snapshot; `load` adds the model and
 * active history for that selection. Auxiliary operations resolve only the
 * capabilities they need; request preparation stays separate from selection.
 */
export interface Interface {
  /** Selects the Session, agent, instructions, and tools used by subsequent work. */
  readonly select: (sessionID: SessionSchema.ID) => Effect.Effect<Selection, AgentNotFoundError>
  /** Resolves the model and active history for that selection. */
  readonly load: (selection: Selection) => Effect.Effect<Loaded, SessionRunnerModel.Error>
  readonly resolveModel: (
    session: SessionSchema.Info,
    request: { readonly kind: SessionRequestKind; readonly agent: Agent.ID },
  ) => Effect.Effect<SessionRunnerModel.Resolved, SessionRunnerModel.Error>
  /**
   * Selects auxiliary title capabilities without instruction or tool preflight. `agent` names another one-shot
   * auxiliary agent that selects its model the same way, such as `suggest`; it defaults to `title`.
   */
  readonly selectTitle: (
    session: SessionSchema.Info,
    agent?: Agent.ID,
  ) => Effect.Effect<
    | {
        readonly agent: Agent.Info
        readonly primary: SessionRunnerModel.Resolved | undefined
        readonly selected: SessionRunnerModel.Resolved
        readonly fallbacks?: readonly SessionRunnerModel.Resolved[]
        readonly fallbackUsed?: boolean
      }
    | undefined
  >
  readonly request: SessionModelRequest.Interface
}

/** Location-scoped model-context loader for durable Session Steps. */
export class Service extends Context.Service<Service, Interface>()("@opencode/SessionContext") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const agents = yield* Agent.Service
    const builtins = yield* InstructionBuiltIns.Service
    const model = yield* Model.Service
    const db = (yield* Database.Service).db
    const discovery = yield* InstructionDiscovery.Service
    const entries = yield* InstructionEntry.Service
    const flags = yield* Flag.Service
    const environment = yield* Environment.Service
    const location = yield* Location.Service
    const sessionCwd = yield* SessionCwd.make
    const cwdInstructions = yield* SessionCwdInstructions.Service
    const machineInstructions = yield* MachineInstructions.Service
    const mcpInstructions = yield* McpInstructions.Service
    const mcpTools = yield* McpTool.Service
    const models = yield* SessionRunnerModel.Service
    const request = yield* SessionModelRequest.Service
    const referenceInstructions = yield* ReferenceInstructions.Service
    const skillInstructions = yield* SkillInstructions.Service
    const store = yield* SessionStore.Service
    const registry = yield* Tool.Service
    const services = yield* CodeModeTool.services
    const api = yield* CodeModeApi.Service
    const agentRunner = yield* CodeModeAgents.Service
    const websearch = yield* WebSearch.Service
    const signatures = yield* ThinkingSignature.Service

    const resolveModel = (
      session: SessionSchema.Info,
      request: { readonly kind: SessionRequestKind; readonly agent: Agent.ID },
    ) => models.resolve(session, model.available, request).pipe(Effect.map(signatures.apply))

    const selectTitle = Effect.fn("SessionContext.selectTitle")(function* (
      session: SessionSchema.Info,
      agentID: Agent.ID = Agent.ID.make("title"),
    ) {
      const agent = yield* agents.get(agentID)
      if (!agent) return
      const resolveRef = (ref: Model.Ref) =>
        resolveModel({ ...session, model: ref }, { kind: "title", agent: agent.id }).pipe(
          Effect.orElseSucceed(() => undefined),
        )
      const primary = yield* resolveModel(session, { kind: "title", agent: agent.id }).pipe(
        Effect.orElseSucceed(() => undefined),
      )
      const agentModelInfo = agent.model ? yield* model.get(agent.model.providerID, agent.model.id) : undefined
      const agentModelRef = agent.model
        ? Model.Ref.make({
            providerID: agent.model.providerID,
            id: agent.model.id,
            ...(agent.model.variant
              ? { variant: agent.model.variant }
              : agentModelInfo && minimalVariant(agentModelInfo)
                ? { variant: minimalVariant(agentModelInfo) }
                : {}),
          })
        : undefined
      const candidate = yield* Effect.gen(function* () {
        if (agent.model) {
          return agentModelInfo && { info: agentModelInfo, variant: agent.model.variant ?? minimalVariant(agentModelInfo) }
        }
        if (!primary) return
        const small = yield* model.small(primary.ref.providerID)
        if (small) return { info: small, variant: minimalVariant(small) }
        // Without a lower variant, the primary model at its selected variant is already the fallback.
        const info = yield* model.get(primary.ref.providerID, primary.ref.id)
        const variant = info && lowerVariant(info, primary.ref.variant)
        return variant && { info, variant }
      })
      const preferred =
        candidate &&
        (yield* resolveRef(
          Model.Ref.make({
            providerID: candidate.info.providerID,
            id: candidate.info.id,
            ...(candidate.variant ? { variant: candidate.variant } : {}),
          }),
        ))
      const isSuggest = agentID === Agent.ID.make("suggest")
      const seedRef = preferred?.ref ?? agentModelRef ?? primary?.ref
      const sameRef = (a: Model.Ref, b: Model.Ref) =>
        a.providerID === b.providerID && a.id === b.id && a.variant === b.variant
      const collectFallbacks = Effect.fnUntraced(function* (exclude: Model.Ref | undefined, floor: Model.Ref | undefined) {
        const list: SessionRunnerModel.Resolved[] = []
        const push = (resolved: SessionRunnerModel.Resolved | undefined) => {
          if (!resolved) return
          if (exclude && sameRef(resolved.ref, exclude)) return
          if (list.some((item) => sameRef(item.ref, resolved.ref))) return
          list.push(resolved)
        }
        if (floor && floor.providerID === "google-ai-plan") {
          const antigravityID = Provider.ID.make("antigravity")
          const info = yield* model.get(antigravityID, floor.id)
          if (info) {
            const targetVariant =
              floor.variant && info.variants.some((item) => item.id === floor.variant)
                ? floor.variant
                : minimalVariant(info)
            // Omitting the variant on Antigravity defaults to highest effort, so never drop a low variant.
            if (!isLowVariant(floor.variant) || targetVariant !== undefined) {
              push(
                yield* resolveRef(
                  Model.Ref.make({
                    providerID: antigravityID,
                    id: floor.id,
                    ...(targetVariant ? { variant: targetVariant } : {}),
                  }),
                ),
              )
            }
          }
        }
        if (primary) {
          const small = yield* model.small(primary.ref.providerID)
          if (small) {
            const variant = minimalVariant(small)
            const ref = Model.Ref.make({
              providerID: small.providerID,
              id: small.id,
              ...(variant ? { variant } : {}),
            })
            if (!floor || isSafeFallback(floor, ref)) push(yield* resolveRef(ref))
          }
          const primaryInfo = yield* model.get(primary.ref.providerID, primary.ref.id)
          const lowered = primaryInfo && lowerVariant(primaryInfo, primary.ref.variant)
          if (lowered) {
            const ref = Model.Ref.make({
              providerID: primary.ref.providerID,
              id: primary.ref.id,
              variant: lowered,
            })
            if (!floor || isSafeFallback(floor, ref)) push(yield* resolveRef(ref))
          }
          if (!isSuggest || !floor || isSafeFallback(floor, primary.ref)) {
            push(primary)
          }
        }
        return list
      })
      if (preferred) {
        const fallbacks = yield* collectFallbacks(preferred.ref, seedRef)
        return { agent, primary, selected: preferred, fallbacks, fallbackUsed: false }
      }
      const fallbackCandidates = yield* collectFallbacks(undefined, seedRef)
      const [selected, ...fallbacks] = fallbackCandidates
      if (!selected) return
      return { agent, primary, selected, fallbacks, fallbackUsed: Boolean(agent.model) }
    })

    const select = Effect.fn("SessionContext.select")(function* (sessionID: SessionSchema.ID) {
      const session = yield* store.get(sessionID)
      if (!session) return yield* Effect.die(new Error(`Session not found: ${sessionID}`))
      if (session.location.directory !== location.directory || session.location.workspaceID !== location.workspaceID)
        return yield* Effect.interrupt

      yield* mcpTools.flush
      const agent = yield* agents.select(session.agent)
      if (!agent.info) return yield* new AgentNotFoundError({ sessionID: session.id, agent: session.agent ?? agent.id })
      // Session permissions narrow discovery the same way they narrow the tool snapshot.
      const policy = Permission.Policy.fromRules(agent.info.permissions, session.permissions ?? [])
      const [selected, hasWebSearch, fullCodeMode, opencodeApi, agentsFlag, agentsImplementation] = yield* Effect.all(
        [
          models.select(session, model.available).pipe(Effect.orElseSucceed(() => undefined)),
          websearch.available(),
          flags.enabled("full_codemode"),
          flags.enabled("opencode_api"),
          flags.enabled("codemode_agents"),
          agentRunner.current,
        ],
        { concurrency: "unbounded" },
      )
      // The flag alone isn't enough: the plugin that runs agent() and llm() registers only if it was on at startup.
      const codeModeAgents = agentsFlag && agentsImplementation !== undefined
      const fallbackRef = session.model ?? agent.info.model
      const policyModel = selected?.info ?? (fallbackRef && Model.Info.default(fallbackRef.providerID, fallbackRef.id))
      const mode = { full: fullCodeMode && Tool.codeModeAvailable(policy), agents: codeModeAgents }
      const tools = yield* registry.snapshot(policy, {
        mode,
        services,
        // `opencode://` reaches this server's own API, which a confined workspace environment must not.
        api: Context.make(
          CodeModeApi.Service,
          environment.id === Environment.localID ? (opencodeApi ? api : CodeModeApi.disabled) : CodeModeApi.unavailable,
        ).pipe(Context.add(Location.Service, location)),
        agents: Context.make(CodeModeAgents.Service, agentRunner),
        // An agent that can't run `execute` (such as explore) keeps every tool direct, so give it the flag-off policy.
        tools: modelTools({ model: policyModel, websearch: hasWebSearch, fullCodeMode: mode.full }),
      })
      const cwd = yield* sessionCwd.current(session.id)
      const loaded = yield* Effect.all(
        {
          builtins: builtins.load({ cwd: cwd && SessionCwd.describe(cwd, environment.id) }),
          cwd: cwdInstructions.load(cwd, session.id, { exclude: agent.info.instructionsExclude }),
          discovery: discovery.load({ exclude: agent.info.instructionsExclude }),
          skills: skillInstructions.load(policy),
          references: referenceInstructions.load(),
          mcp: mcpInstructions.load(tools),
          machines: machineInstructions.load(),
          entries: entries.load(sessionID),
        },
        { concurrency: "unbounded" },
      )
      return {
        session,
        agent: { ...agent, info: agent.info },
        // Ordered from most to least shared across sessions so the baseline stays a reusable
        // prompt-cache prefix: user-level catalog and guidance, then project instructions, then
        // the date and environment, which vary by day and directory.
        instructions: Instructions.combine([
          CodeModeInstructions.make(tools.codeModeCatalog),
          CodeModeAgents.instructions(
            codeModeAgents && tools.codeModeCatalog !== undefined,
            !Permission.Policy.isActionDenied(policy, "subagent"),
          ),
          loaded.mcp,
          loaded.references,
          loaded.skills,
          loaded.machines,
          loaded.discovery,
          loaded.builtins,
          loaded.cwd,
          loaded.entries,
          // Last: it changes whenever the user switches agents, so the sources above stay cached.
          AgentInstructions.make(agent.info),
        ]),
        tools,
      }
    })

    const load = Effect.fn("SessionContext.load")(function* (selection: Selection) {
      const model = yield* resolveModel(selection.session, { kind: "primary", agent: selection.agent.id })
      const history = yield* SessionHistory.entriesForRunner(
        db,
        selection.session.id,
        selection.instructions,
        model.ref,
      )
      return {
        session: selection.session,
        agent: selection.agent,
        model,
        initial: history.initial,
        messages: history.entries.map((entry) => entry.message),
        tools: selection.tools,
      }
    })

    return Service.of({ select, load, resolveModel, selectTitle, request })
  }),
)

/** Variant IDs that minimize reasoning output, in preference order. */
const MINIMAL_REASONING_VARIANTS = ["none", "minimal", "low"].map((id) => Model.VariantID.make(id))
const LOW_VARIANT_IDS = new Set(["none", "minimal", "low"])
const HIGH_VARIANT_IDS = new Set(["high", "xhigh", "max"])

export const isLowVariant = (variant: Model.VariantID | string | undefined): boolean =>
  variant !== undefined && LOW_VARIANT_IDS.has(String(variant).toLowerCase())

export const isHeavyModelRef = (ref: Model.Ref): boolean => {
  if (ref.id.toLowerCase().includes("claude-opus")) return true
  return ref.variant !== undefined && HIGH_VARIANT_IDS.has(String(ref.variant).toLowerCase())
}

/**
 * Prevents a low-cost auxiliary request (such as `#low` suggestions) from escalating to a
 * `#high`/`#xhigh`/`#max` or `claude-opus` primary model when its preferred model fails.
 */
export const isSafeFallback = (selected: Model.Ref, candidate: Model.Ref): boolean => {
  if (isLowVariant(selected.variant) && isHeavyModelRef(candidate)) return false
  return true
}

const minimalVariant = (info: Model.Info) =>
  MINIMAL_REASONING_VARIANTS.find((id) => info.variants.some((item) => item.id === id))

/**
 * `none` and `minimal` always reduce reasoning. `low` can enable reasoning on a model whose default
 * does not reason, so it is only used when it ranks below the variant the session selected.
 */
const lowerVariant = (info: Model.Info, selected: Model.VariantID | undefined) => {
  const rank = (id: Model.VariantID | undefined) => info.variants.findIndex((item) => item.id === id)
  return MINIMAL_REASONING_VARIANTS.find((id) => rank(id) !== -1 && (id !== "low" || rank(id) < rank(selected)))
}

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Agent.node,
    CodeModeAgents.node,
    CodeModeApi.node,
    Model.node,
    Database.node,
    Environment.node,
    FileAccess.node,
    FileMutation.node,
    FileWrite.node,
    Flag.node,
    InstructionBuiltIns.node,
    InstructionDiscovery.node,
    InstructionEntry.node,
    Location.node,
    MachineInstructions.node,
    Environments.node,
    McpInstructions.node,
    McpTool.node,
    ReferenceInstructions.node,
    SessionCwdInstructions.node,
    SessionRunnerModel.node,
    SessionModelRequest.node,
    SessionStore.node,
    SkillInstructions.node,
    ThinkingSignature.node,
    Tool.node,
    WebSearch.node,
  ],
})
