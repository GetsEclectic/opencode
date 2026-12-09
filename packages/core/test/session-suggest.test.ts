import { TestAI } from "@opencode/ai/testing"
import { beforeEach, describe, expect, test } from "bun:test"
import { StreamEvent, LanguageModel, type AIError, type LLMRequest } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/internal/protocols"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { aiClient } from "@opencode/core/effect/app-node-platform"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionSuggest } from "@opencode/core/session/suggest"
import { Document, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, Layer, Stream } from "effect"
import { testEffect } from "./lib/effect"

describe("SessionSuggest.parse", () => {
  test("reads plain lines", () => {
    expect(
      SessionSuggest.parse("Did a set of face pulls, 12 reps\nSkip face pulls today\nHow heavy should I go?"),
    ).toEqual(["Did a set of face pulls, 12 reps", "Skip face pulls today", "How heavy should I go?"])
  })

  test("strips numbering, bullets, labels and quotes", () => {
    expect(
      SessionSuggest.parse(
        'Here are three suggestions:\n1. "Did 3x12 face pulls"\n2) “Only got 10 on the last set”\n- `What comes after this?`\n* Suggestion 4: extra',
      ),
    ).toEqual(["Did 3x12 face pulls", "Only got 10 on the last set", "What comes after this?"])
  })

  test("reads a JSON array or an object holding one, inside a code fence", () => {
    expect(SessionSuggest.parse('```json\n["Run the tests", "Push it", "Why did it fail?"]\n```')).toEqual([
      "Run the tests",
      "Push it",
      "Why did it fail?",
    ])
    expect(SessionSuggest.parse('{"suggestions": ["Ship it", 3, "Wait"]}')).toEqual(["Ship it", "Wait"])
  })

  test("dedupes ignoring case and punctuation and caps at three", () => {
    expect(SessionSuggest.parse("Ship it\nship it!\nSHIP IT.\nRun tests\nDeploy\nRollback\nMore")).toEqual([
      "Ship it",
      "Run tests",
      "Deploy",
    ])
  })

  test("drops filler, intro lines, overlong lines and blanks", () => {
    expect(SessionSuggest.parse(`\n\nThanks!\nOk\nSure:\n${"x".repeat(150)}\n  Log it as 12 reps  \n`)).toEqual([
      "Log it as 12 reps",
    ])
    expect(SessionSuggest.parse("")).toEqual([])
    expect(SessionSuggest.parse("[]")).toEqual([])
  })
})

describe("SessionSuggest.transcript", () => {
  test("keeps the recent turns with the end of long assistant replies", () => {
    const user = (text: string) => ({ type: "user", id: SessionMessage.ID.create(), text }) as SessionMessage.Info
    const assistant = (text: string) =>
      ({
        type: "assistant",
        id: SessionMessage.ID.create(),
        content: [{ type: "text", text }],
      }) as unknown as SessionMessage.Info
    const text = SessionSuggest.transcript([
      user("OLDEST"),
      ...Array.from({ length: 6 }, (_, i) => user(`turn ${i}`)),
      assistant(`${"filler ".repeat(1_000)}Next: 3x12 face pulls`),
    ])
    expect(text).not.toContain("OLDEST")
    expect(text).toContain("User: turn 5")
    expect(text.endsWith("Next: 3x12 face pulls")).toBe(true)
  })
})

let requests: LLMRequest[] = []
let suggestionsOff = false
const suggestionsOffDocument = new Document({
  type: "document",
  info: new Info({ experimental: new ConfigExperimental.Info({ suggestions: false }) }),
})
let reply: () => Stream.Stream<StreamEvent, AIError>
const model = LanguageModel.make({
  id: "suggest-model",
  provider: "test",
  api: OpenAIChat.api.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
})
const text = (value: string) => () =>
  Stream.make(
    StreamEvent.textDelta({ id: "suggest", text: value }),
    StreamEvent.finish({
      reason: "stop",
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        nonCachedInputTokens: 10,
        cacheReadInputTokens: 0,
        cacheWriteInputTokens: 0,
      },
    }),
  )
const client = TestAI.layer({
  stream: (request: LLMRequest) => {
    requests.push(request)
    return reply()
  },
  generate: () => Effect.die("unused"),
})
const models = Layer.mock(SessionRunnerModel.Service)({
  resolve: (session) =>
    Effect.succeed(
      SessionRunnerModel.resolved(model, {
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        cost: [],
        limit: { context: 200_000, output: 32_000 },
        variant: session.model?.variant,
      }),
    ),
})
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      Agent.node,
      PluginHooks.node,
      SessionSuggest.cacheNode,
      SessionSuggest.node,
    ]),
    [
      aiClient.replace(client),
      Model.node.replace(
        Layer.mock(Model.Service, { small: () => Effect.succeed(undefined), get: () => Effect.succeed(undefined) }),
      ),
      SessionRunnerModel.node.replace(models),
      Config.node.replace(
        Layer.mock(Config.Service, {
          entries: () => Effect.sync(() => (suggestionsOff ? [suggestionsOffDocument] : [])),
        }),
      ),
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
      PluginSupervisor.node.replace(Layer.empty),
    ],
  ),
)

beforeEach(() => {
  requests = []
  suggestionsOff = false
  reply = text("Did a set of face pulls, 12 reps\nOnly got 10 on the last set\nCan I swap them for band pull-aparts?")
})

const setup = (id: string, options?: { readonly parentID?: Session.ID }) =>
  Effect.gen(function* () {
    const agents = yield* Agent.Service
    yield* agents.transform((editor) => {
      editor.update(Agent.ID.make("suggest"), (agent) => {
        agent.mode = "primary"
        agent.hidden = true
        agent.system = "You predict replies."
      })
    })
    const { db } = yield* Database.Service
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    const sessionID = Session.ID.make(id)
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: id,
        directory: "/project",
        parent_id: options?.parentID,
        version: "test",
      })
      .run()
      .pipe(Effect.orDie)
    const bus = yield* Bus.Service
    const inboxID = SessionMessage.ID.create()
    yield* bus.publish(SessionEvent.InboxEnqueued, {
      sessionID,
      inboxID,
      item: { type: "user", payload: { text: "What's next in my workout?" }, delivery: "steer" },
    })
    yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID })
    const assistantMessageID = SessionMessage.ID.create()
    yield* bus.publish(SessionEvent.Step.Started, {
      sessionID,
      assistantMessageID,
      agent: Agent.ID.make("build"),
      model: Model.Ref.make({ id: Model.ID.make("suggest-model"), providerID: Provider.ID.make("test") }),
      started: 0,
    })
    yield* bus.publish(SessionEvent.Text.Started, { sessionID, assistantMessageID, ordinal: 0 })
    yield* bus.publish(SessionEvent.Text.Ended, {
      sessionID,
      assistantMessageID,
      ordinal: 0,
      text: "Nice work. Next: 3x12 face pulls at 40 lb.",
    })
    const events: Array<{ type: string; data: unknown }> = []
    yield* bus.listen((event) =>
      Effect.sync(() => {
        if (event.type === "session.suggestions") events.push({ type: event.type, data: event.data })
      }),
    )
    return { sessionID, assistantMessageID, events }
  })

it.effect("predicts replies to the latest assistant message, caches and publishes them", () =>
  Effect.gen(function* () {
    const { sessionID, assistantMessageID, events } = yield* setup("ses_suggest_generate")
    const suggest = yield* SessionSuggest.Service
    yield* suggest.generate(sessionID)

    expect(requests).toHaveLength(1)
    expect(requests[0]?.tools).toEqual([])
    expect(requests[0]?.system.map((part) => part.text)).toEqual(["You predict replies."])
    const sent = JSON.stringify(requests[0]?.messages)
    expect(sent).toContain("What's next in my workout?")
    expect(sent).toContain("Next: 3x12 face pulls at 40 lb.")
    const expected = {
      messageID: assistantMessageID,
      suggestions: [
        "Did a set of face pulls, 12 reps",
        "Only got 10 on the last set",
        "Can I swap them for band pull-aparts?",
      ],
    }
    const cache = yield* SessionSuggest.Cache
    expect(yield* cache.get(sessionID)).toEqual(expected)
    expect(events).toEqual([{ type: "session.suggestions", data: { sessionID, ...expected } }])
  }),
)

it.effect("clears cached suggestions with an empty event when a new turn starts", () =>
  Effect.gen(function* () {
    const { sessionID, events } = yield* setup("ses_suggest_clear")
    const suggest = yield* SessionSuggest.Service
    const cache = yield* SessionSuggest.Cache
    yield* suggest.generate(sessionID)
    yield* suggest.clear(sessionID)
    expect(yield* cache.get(sessionID)).toEqual({ suggestions: [] })
    expect(events.at(-1)).toEqual({ type: "session.suggestions", data: { sessionID, suggestions: [] } })
    // Nothing left to clear publishes nothing.
    yield* suggest.clear(sessionID)
    expect(events).toHaveLength(2)
  }),
)

it.effect("skips subagent sessions", () =>
  Effect.gen(function* () {
    const parent = yield* setup("ses_suggest_parent")
    const child = yield* setup("ses_suggest_child", { parentID: parent.sessionID })
    const suggest = yield* SessionSuggest.Service
    yield* suggest.generate(child.sessionID)
    expect(requests).toHaveLength(0)
    expect(yield* (yield* SessionSuggest.Cache).get(child.sessionID)).toEqual({ suggestions: [] })
  }),
)

it.effect("skips when the latest message is the user's", () =>
  Effect.gen(function* () {
    const { sessionID } = yield* setup("ses_suggest_user_last")
    const bus = yield* Bus.Service
    const inboxID = SessionMessage.ID.create()
    yield* bus.publish(SessionEvent.InboxEnqueued, {
      sessionID,
      inboxID,
      item: { type: "user", payload: { text: "Done" }, delivery: "steer" },
    })
    yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID })
    yield* (yield* SessionSuggest.Service).generate(sessionID)
    expect(requests).toHaveLength(0)
  }),
)

it.effect("does nothing when experimental.suggestions is false", () =>
  Effect.gen(function* () {
    const { sessionID } = yield* setup("ses_suggest_off")
    suggestionsOff = true
    yield* (yield* SessionSuggest.Service).generate(sessionID)
    expect(requests).toHaveLength(0)
  }),
)

it.effect("swallows a failed request and keeps no suggestions", () =>
  Effect.gen(function* () {
    const { sessionID, events } = yield* setup("ses_suggest_error")
    reply = () => Stream.die(new Error("boom"))
    yield* (yield* SessionSuggest.Service).generate(sessionID)
    expect(yield* (yield* SessionSuggest.Cache).get(sessionID)).toEqual({ suggestions: [] })
    expect(events).toHaveLength(0)
  }),
)
