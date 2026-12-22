import { TestAI } from "@opencode/ai/testing"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { AIError, InvalidRequestError, StreamEvent, LanguageModel, type LLMRequest } from "@opencode/ai/effect"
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
import { SessionContext } from "@opencode/core/session/context"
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
  const user = (text: string, metadata?: Record<string, unknown>) =>
    ({ type: "user", id: SessionMessage.ID.create(), text, ...(metadata ? { metadata } : {}) }) as SessionMessage.Info
  const tool = (name: string, input: Record<string, unknown>, status = "completed") => ({
    type: "tool",
    id: `call_${name}`,
    name,
    state: { status, input },
  })
  const assistant = (text: string, tools: ReturnType<typeof tool>[] = []) =>
    ({
      type: "assistant",
      id: SessionMessage.ID.create(),
      content: [...tools, ...(text ? [{ type: "text", text }] : [])],
    }) as unknown as SessionMessage.Info

  test("keeps the recent turns with the end of long assistant replies", () => {
    const text = SessionSuggest.transcript([
      user("OLDEST"),
      ...Array.from({ length: 6 }, (_, i) => user(`turn ${i}`)),
      assistant(`${"filler ".repeat(1_000)}Next: 3x12 face pulls`),
    ])
    // The first request is session context; the oldest turns drop out of the earlier messages.
    expect(text).toContain("<session>\nOriginal request: OLDEST\n</session>")
    expect(text).not.toContain("User: OLDEST")
    expect(text).not.toContain("User: turn 0")
    expect(text).toContain("User: turn 5")
    expect(text.endsWith("Next: 3x12 face pulls\n</latest_assistant_message>")).toBe(true)
    expect(text.length).toBeLessThanOrEqual(7_500)
  })

  test("renders session, earlier and latest blocks with tool summaries and automated tagging", () => {
    const text = SessionSuggest.transcript(
      [
        user("Fix the auth bug in login.ts"),
        assistant("Looking now.", [tool("read", { path: "/repo/src/login.ts" })]),
        user("[Wake] timer fired"),
        user("Rest done", { automation: true }),
        user("From session ses_x: build finished"),
        user("Tell Ben the rest timer ended"),
        user("Any luck?"),
        assistant("", [
          tool("bash", { command: "bun test   test/login.test.ts" }),
          tool("edit", { path: "src/login.ts" }),
        ]),
        assistant("Preflight is green on branch fix-auth. Ready to land?", [
          tool("execute", { code: 'await tools.shell({ command: "bin/k4y-preflight wt lexo" })' }),
          tool("subagent", { description: "Review the auth diff" }),
          tool("question", {}),
          tool("webfetch", {}, "error"),
        ]),
      ],
      { title: "Auth bug fix" },
    )
    expect(
      text.startsWith(
        "<session>\nSession title: Auth bug fix\nOriginal request: Fix the auth bug in login.ts\n</session>",
      ),
    ).toBe(true)
    expect(text).toContain("<earlier_messages>")
    expect(text).toContain("System/Automated: [Wake] timer fired")
    expect(text).toContain("System/Automated: Rest done")
    expect(text).toContain("System/Automated: From session ses_x: build finished")
    expect(text).toContain("System/Automated: Tell Ben the rest timer ended")
    expect(text).toContain("User: Any luck?")
    expect(text).toContain(
      "<latest_assistant_message>\nTools run this turn: [ran `bun test test/login.test.ts`] [edit login.ts] [ran `bin/k4y-preflight wt lexo`] [subagent: Review the auth diff] [asked question] [tool webfetch] (ERROR)\nPreflight is green on branch fix-auth. Ready to land?\n</latest_assistant_message>",
    )
    // Five earlier entries are kept, so the first user message and first assistant turn drop out of them.
    expect(text).not.toContain("Assistant: Tools: [read login.ts]")
  })

  test("shows earlier assistant tools and skips the session block for short conversations", () => {
    const text = SessionSuggest.transcript([
      user("Check the build"),
      assistant("Build is red.", [tool("read", { path: "/repo/build.log" })]),
      user("Fix it"),
      assistant("Fixed and green."),
    ])
    expect(text).toBe(
      "<earlier_messages>\nUser: Check the build\n\nAssistant: Tools: [read build.log]\nBuild is red.\n\nUser: Fix it\n</earlier_messages>\n\n<latest_assistant_message>\nFixed and green.\n</latest_assistant_message>",
    )
  })

  test("falls back to the earlier messages when no assistant text exists", () => {
    expect(SessionSuggest.transcript([user("hello")])).toBe("<earlier_messages>\nUser: hello\n</earlier_messages>")
    expect(SessionSuggest.transcript([])).toBe("")
  })

  test("prompt wraps plain conversations and passes structured ones through", () => {
    expect(SessionSuggest.prompt("User: hi")).toContain("<conversation>\nUser: hi\n</conversation>")
    const structured = SessionSuggest.prompt("<latest_assistant_message>\nhi\n</latest_assistant_message>")
    expect(structured).not.toContain("<conversation>")
    expect(structured).toBe(
      "Here is the recent conversation:\n\n<latest_assistant_message>\nhi\n</latest_assistant_message>\n\nReply with only the user's most likely next messages, one per line.",
    )
  })

  test("never pulls assistant text from before the latest user message", () => {
    const text = SessionSuggest.transcript([
      user("Fix login"),
      assistant("Option A or Option B?"),
      user("Go with Option A"),
      assistant("", [tool("edit", { path: "login.ts" })]),
    ])
    expect(text).toBe(
      "<earlier_messages>\nUser: Fix login\n\nAssistant: Option A or Option B?\n\nUser: Go with Option A\n</earlier_messages>\n\n<latest_assistant_message>\nTools run this turn: [edit login.ts]\n</latest_assistant_message>",
    )
    // Nothing after the latest user message: no latest block at all.
    const pending = SessionSuggest.transcript([
      user("Fix login"),
      assistant("Option A or Option B?"),
      user("Go with A"),
    ])
    expect(pending).not.toContain("<latest_assistant_message>")
    expect(pending).toContain("User: Go with A\n</earlier_messages>")
  })
})

describe("SessionSuggest.classifyReply", () => {
  const offered = ["Go ahead and land it", "Show me the diff first", "Run the full check"]

  test("matches a suggestion exactly, ignoring case and punctuation", () => {
    expect(SessionSuggest.classifyReply(offered, "show me the DIFF first!")).toEqual({
      matchedIndex: 1,
      bestIndex: 1,
      bestSimilarity: 1,
      outcome: "exact",
    })
  })

  test("counts a close rewrite as edited", () => {
    const result = SessionSuggest.classifyReply(offered, "Go ahead and land it now")
    expect(result.matchedIndex).toBeNull()
    expect(result.bestIndex).toBe(0)
    expect(result.bestSimilarity!).toBeGreaterThanOrEqual(0.55)
    expect(result.bestSimilarity!).toBeLessThan(1)
    expect(result.outcome).toBe("edited")
  })

  test("counts an unrelated reply as ignored", () => {
    const result = SessionSuggest.classifyReply(offered, "What about the Swedish keyboard layout?")
    expect(result.matchedIndex).toBeNull()
    expect(result.bestSimilarity!).toBeLessThan(0.55)
    expect(result.outcome).toBe("ignored")
    expect(SessionSuggest.matchOutcome).toBe(SessionSuggest.classifyReply)
  })

  test("handles no suggestions", () => {
    expect(SessionSuggest.classifyReply([], "hi")).toEqual({
      matchedIndex: null,
      bestIndex: null,
      bestSimilarity: null,
      outcome: "ignored",
    })
  })
})

describe("SessionSuggest.ledgerFile", () => {
  const saved = process.env.OPENCODE_SUGGESTIONS_LEDGER
  afterEach(() => {
    if (saved === undefined) delete process.env.OPENCODE_SUGGESTIONS_LEDGER
    else process.env.OPENCODE_SUGGESTIONS_LEDGER = saved
  })

  test("is off under tests unless configured, and off when disabled", () => {
    delete process.env.OPENCODE_SUGGESTIONS_LEDGER
    expect(SessionSuggest.ledgerFile()).toBeUndefined()
    process.env.OPENCODE_SUGGESTIONS_LEDGER = "off"
    expect(SessionSuggest.ledgerFile()).toBeUndefined()
    process.env.OPENCODE_SUGGESTIONS_LEDGER = "0"
    expect(SessionSuggest.ledgerFile()).toBeUndefined()
    process.env.OPENCODE_SUGGESTIONS_LEDGER = "/tmp/x/suggestions.jsonl"
    expect(SessionSuggest.ledgerFile()).toEqual({ file: "/tmp/x/suggestions.jsonl", configured: true })
  })
})

describe("SessionSuggest.shouldSkip", () => {
  const base = { id: Session.ID.make("ses_interactive_1"), title: "Normal chat" }

  test("skips missing, subagent, archived, bk-* eval, and automated session prefixes", () => {
    expect(SessionSuggest.shouldSkip(undefined)).toBe(true)
    expect(SessionSuggest.shouldSkip({ ...base, parentID: Session.ID.make("ses_parent") })).toBe(true)
    expect(SessionSuggest.shouldSkip({ ...base, time: { archived: new Date().toISOString() } })).toBe(true)
    expect(SessionSuggest.shouldSkip({ ...base, time: { archived: 1_700_000_000_000 } })).toBe(true)
    expect(SessionSuggest.shouldSkip({ ...base, title: "bk-eval-123" })).toBe(true)
    for (const prefix of [
      "ses_factory_",
      "ses_alert_",
      "ses_cut_",
      "ses_digest_",
      "ses_dell_nudge",
      "ses_shepherd_",
    ]) {
      expect(SessionSuggest.shouldSkip({ ...base, id: Session.ID.make(`${prefix}abc`) })).toBe(true)
    }
  })

  test("allows normal interactive root sessions", () => {
    expect(SessionSuggest.shouldSkip(base)).toBe(false)
    expect(SessionSuggest.shouldSkip({ ...base, title: undefined, time: { archived: undefined } })).toBe(false)
    expect(SessionSuggest.shouldSkip({ ...base, id: Session.ID.make("ses_normal_factory") })).toBe(false)
  })
})

describe("SessionContext fallback safety helpers", () => {
  const ref = (providerID: string, id: string, variant?: string) =>
    Model.Ref.make({
      providerID: Provider.ID.make(providerID),
      id: Model.ID.make(id),
      ...(variant ? { variant: Model.VariantID.make(variant) } : {}),
    })

  test("blocks escalating low-cost variants to high/xhigh/max or claude-opus", () => {
    expect(SessionContext.isSafeFallback(ref("google-ai-plan", "gemini-4-neon", "low"), ref("antigravity", "gemini-4-neon", "high"))).toBe(false)
    expect(SessionContext.isSafeFallback(ref("google-ai-plan", "gemini-4-neon", "low"), ref("antigravity", "gemini-4-neon", "xhigh"))).toBe(false)
    expect(SessionContext.isSafeFallback(ref("google-ai-plan", "gemini-4-neon", "low"), ref("antigravity", "gemini-4-neon", "max"))).toBe(false)
    expect(SessionContext.isSafeFallback(ref("google-ai-plan", "gemini-4-neon", "low"), ref("antigravity", "claude-opus-5-5", "high"))).toBe(false)
    expect(SessionContext.isSafeFallback(ref("google-ai-plan", "gemini-4-neon", "low"), ref("antigravity", "claude-opus-5-5"))).toBe(false)
    expect(SessionContext.isSafeFallback(ref("google-ai-plan", "gemini-4-neon", "minimal"), ref("antigravity", "gemini-4-neon", "high"))).toBe(false)
    expect(SessionContext.isSafeFallback(ref("google-ai-plan", "gemini-4-neon", "none"), ref("antigravity", "claude-opus-5-5"))).toBe(false)
  })

  test("allows same/lower/medium non-opus fallbacks and non-low selections", () => {
    expect(SessionContext.isSafeFallback(ref("google-ai-plan", "gemini-4-neon", "low"), ref("antigravity", "gemini-4-neon", "low"))).toBe(true)
    expect(SessionContext.isSafeFallback(ref("google-ai-plan", "gemini-4-neon", "low"), ref("antigravity", "gemini-helium", "low"))).toBe(true)
    expect(SessionContext.isSafeFallback(ref("google-ai-plan", "gemini-4-neon", "low"), ref("antigravity", "gemini-4-neon", "medium"))).toBe(true)
    expect(SessionContext.isSafeFallback(ref("test", "suggest-model"), ref("test", "other-model", "high"))).toBe(true)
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

const setup = (
  id: string,
  options?: { readonly parentID?: Session.ID; readonly title?: string; readonly timeArchived?: number },
) =>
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
        title: options?.title,
        time_archived: options?.timeArchived,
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

it.effect("skips archived, bk-* eval, and automated/factory/cron sessions", () =>
  Effect.gen(function* () {
    const suggest = yield* SessionSuggest.Service
    const archived = yield* setup("ses_suggest_archived", { timeArchived: Date.now() })
    const bk = yield* setup("ses_suggest_bk", { title: "bk-judge-42" })
    const factory = yield* setup("ses_factory_123")
    const alert = yield* setup("ses_alert_cpu")
    const cut = yield* setup("ses_cut_9")
    const digest = yield* setup("ses_digest_20261222")
    const nudge = yield* setup("ses_dell_nudges")
    const shepherd = yield* setup("ses_shepherd_1")
    for (const s of [archived, bk, factory, alert, cut, digest, nudge, shepherd]) {
      yield* suggest.generate(s.sessionID)
      expect(yield* (yield* SessionSuggest.Cache).get(s.sessionID)).toEqual({ suggestions: [] })
    }
    expect(requests).toHaveLength(0)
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

describe("suggestions ledger", () => {
  const saved = process.env.OPENCODE_SUGGESTIONS_LEDGER
  let ledger = ""
  beforeEach(() => {
    ledger = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "suggest-ledger-")), "nested", "suggestions.jsonl")
    process.env.OPENCODE_SUGGESTIONS_LEDGER = ledger
    reply = text(
      "Did a set of face pulls, 12 reps at 40 lb\nOnly got 10 on the last set\nCan I swap them for band pull-aparts?",
    )
  })
  afterEach(() => {
    if (saved === undefined) delete process.env.OPENCODE_SUGGESTIONS_LEDGER
    else process.env.OPENCODE_SUGGESTIONS_LEDGER = saved
  })
  const rows = () =>
    fs.existsSync(ledger)
      ? fs
          .readFileSync(ledger, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>)
      : []
  const say = (sessionID: Session.ID, value: string) =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const inboxID = SessionMessage.ID.create()
      yield* bus.publish(SessionEvent.InboxEnqueued, {
        sessionID,
        inboxID,
        item: { type: "user", payload: { text: value }, delivery: "steer" },
      })
      yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID })
    })
  const offer = (id: string) =>
    Effect.gen(function* () {
      const created = yield* setup(id)
      yield* (yield* SessionSuggest.Service).generate(created.sessionID)
      return created
    })

  it.effect("records an offered row on generate, including abstentions", () =>
    Effect.gen(function* () {
      const { sessionID, assistantMessageID } = yield* offer("ses_ledger_offered")
      const [row] = rows()
      expect(row).toMatchObject({
        event: "offered",
        session_id: sessionID,
        message_id: assistantMessageID,
        model: "test/suggest-model",
        fallback_used: false,
        suggestions: [
          "Did a set of face pulls, 12 reps at 40 lb",
          "Only got 10 on the last set",
          "Can I swap them for band pull-aparts?",
        ],
        count: 3,
      })
      expect(row?.context_chars).toBeGreaterThan(0)
      expect(row?.latency_ms).toBeGreaterThanOrEqual(0)
      expect(typeof row?.ts).toBe("string")
      // The cache and the published shape stay exactly as before.
      expect(Object.keys(yield* (yield* SessionSuggest.Cache).get(sessionID)).sort()).toEqual([
        "messageID",
        "suggestions",
      ])

      reply = text("")
      yield* (yield* SessionSuggest.Service).generate(sessionID)
      expect(rows().at(-1)).toMatchObject({ event: "offered", suggestions: [], count: 0 })
    }),
  )

  const resolvedCase = (name: string, said: string | undefined, expected: Record<string, unknown>) =>
    it.effect(`records a resolved row: ${name}`, () =>
      Effect.gen(function* () {
        const { sessionID, assistantMessageID } = yield* offer(`ses_ledger_${name}`)
        if (said !== undefined) yield* say(sessionID, said)
        const suggest = yield* SessionSuggest.Service
        yield* suggest.clear(sessionID)
        // Nothing left to resolve: a second clear writes no row.
        yield* suggest.clear(sessionID)
        const resolved = rows().filter((row) => row.event === "resolved")
        expect(resolved).toHaveLength(1)
        expect(resolved[0]).toMatchObject({
          session_id: sessionID,
          message_id: assistantMessageID,
          model: "test/suggest-model",
          ...expected,
        })
        if (said !== undefined) {
          expect(resolved[0]?.user_message_id).toBeString()
          expect(resolved[0]?.time_to_reply_ms).toBeGreaterThanOrEqual(0)
        }
      }),
    )

  resolvedCase("exact", "only got 10 on the last set!", {
    outcome: "exact",
    user_text: "only got 10 on the last set!",
    matched_index: 1,
    best_index: 1,
    best_similarity: 1,
  })
  resolvedCase("edited", "Did a set of face pulls, 11 reps at 40 lb", {
    outcome: "edited",
    matched_index: null,
    best_index: 0,
  })
  resolvedCase("ignored", "Let's call it a day and log the session", {
    outcome: "ignored",
    matched_index: null,
  })
  resolvedCase("automated", "[Wake] rest timer fired", {
    outcome: "automated",
    matched_index: null,
    best_index: null,
    best_similarity: null,
  })
  resolvedCase("cleared", undefined, {
    outcome: "cleared",
    user_text: null,
    matched_index: null,
    best_index: null,
    best_similarity: null,
  })

  it.effect("writes no offered row when the request fails with no distinct fallback", () =>
    Effect.gen(function* () {
      reply = () => Stream.fail(new AIError({ reason: new InvalidRequestError({ message: "rejected" }) }))
      const { sessionID } = yield* offer("ses_ledger_ai_error")
      expect(requests).toHaveLength(1)
      expect(rows()).toEqual([])
      expect(yield* (yield* SessionSuggest.Cache).get(sessionID)).toEqual({ suggestions: [] })
      // Nothing was offered, so a new turn resolves nothing either.
      yield* (yield* SessionSuggest.Service).clear(sessionID)
      expect(rows()).toEqual([])
    }),
  )

  it.effect("clears the cache before resolving, and concurrent clears resolve once", () =>
    Effect.gen(function* () {
      const { sessionID, events } = yield* offer("ses_ledger_concurrent")
      yield* say(sessionID, "Only got 10 on the last set")
      const suggest = yield* SessionSuggest.Service
      yield* Effect.all([suggest.clear(sessionID), suggest.clear(sessionID), suggest.clear(sessionID)], {
        concurrency: "unbounded",
      })
      expect(yield* (yield* SessionSuggest.Cache).get(sessionID)).toEqual({ suggestions: [] })
      expect(rows().filter((row) => row.event === "resolved")).toHaveLength(1)
      // One offer published, one empty list published.
      expect(events).toHaveLength(2)
    }),
  )

  it.effect("still clears the cache when resolving fails", () =>
    Effect.gen(function* () {
      const { sessionID, events } = yield* offer("ses_ledger_unwritable")
      // A ledger under a regular file can never be created, so the append fails.
      const blocker = path.join(path.dirname(path.dirname(ledger)), "blocker")
      fs.writeFileSync(blocker, "")
      process.env.OPENCODE_SUGGESTIONS_LEDGER = path.join(blocker, "suggestions.jsonl")
      yield* say(sessionID, "Only got 10 on the last set")
      yield* (yield* SessionSuggest.Service).clear(sessionID)
      expect(yield* (yield* SessionSuggest.Cache).get(sessionID)).toEqual({ suggestions: [] })
      expect(events.at(-1)).toEqual({ type: "session.suggestions", data: { sessionID, suggestions: [] } })
    }),
  )

  it.effect("writes nothing when disabled", () =>
    Effect.gen(function* () {
      process.env.OPENCODE_SUGGESTIONS_LEDGER = "off"
      const { sessionID } = yield* offer("ses_ledger_off")
      yield* say(sessionID, "Only got 10 on the last set")
      yield* (yield* SessionSuggest.Service).clear(sessionID)
      expect(fs.existsSync(ledger)).toBe(false)
    }),
  )
})

describe("SessionSuggest fallback routing", () => {
  const saved = process.env.OPENCODE_SUGGESTIONS_LEDGER
  let ledger = ""
  const makeResolved = (providerID: string, id: string, variant?: string) =>
    SessionRunnerModel.resolved(
      LanguageModel.make({
        id,
        provider: providerID,
        api: OpenAIChat.api.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
      }),
      {
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        cost: [],
        limit: { context: 200_000, output: 32_000 },
        ...(variant ? { variant: Model.VariantID.make(variant) } : {}),
      },
    )
  const makeInfo = (providerID: string, id: string, variants: readonly string[]) => ({
    ...Model.Info.default(Provider.ID.make(providerID), Model.ID.make(id)),
    variants: variants.map((v) => ({ id: Model.VariantID.make(v), settings: {} })),
  })

  const buildFallbackHarness = (opts: {
    readonly catalog: readonly Model.Info[]
    readonly small?: (providerID: Provider.ID) => Model.Info | undefined
    readonly failProviders?: ReadonlySet<string>
    readonly failModels?: ReadonlySet<string>
    readonly agentModel?: Model.Ref
    readonly sessionModel: Model.Ref
    readonly onCall?: (key: string) => void
  }) => {
    const aiLayer = TestAI.layer({
      stream: (request: LLMRequest) => {
        const key = `${request.model.provider}/${request.model.id}`
        opts.onCall?.(key)
        if (opts.failProviders?.has(request.model.provider) || opts.failModels?.has(key)) {
          return Stream.fail(new AIError({ reason: new InvalidRequestError({ message: "quota exceeded" }) }))
        }
        return text("Run the tests\nCheck the diff\nLand it")()
      },
      generate: () => Effect.die("unused"),
    })
    const modelLayer = Layer.mock(Model.Service)({
      available: () => Effect.succeed(opts.catalog),
      get: (providerID, id) =>
        Effect.succeed(opts.catalog.find((m) => m.providerID === providerID && m.id === id)),
      small: (providerID) => Effect.succeed(opts.small?.(providerID)),
    })
    const runnerModels = Layer.mock(SessionRunnerModel.Service)({
      resolve: (session) => {
        const ref = session.model ?? opts.sessionModel
        if (opts.failProviders?.has(`${ref.providerID}:resolve`)) {
          return Effect.fail(
            new SessionRunnerModel.ModelUnavailableError({ providerID: ref.providerID, modelID: ref.id }),
          )
        }
        return Effect.succeed(makeResolved(ref.providerID, ref.id, ref.variant))
      },
    })
    return AppNodeBuilder.build(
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
        aiClient.replace(aiLayer),
        Model.node.replace(modelLayer),
        SessionRunnerModel.node.replace(runnerModels),
        Config.node.replace(Layer.mock(Config.Service, { entries: () => Effect.succeed([]) })),
        Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
        PluginSupervisor.node.replace(Layer.empty),
      ],
    )
  }

  const runScenario = (
    id: string,
    opts: Parameters<typeof buildFallbackHarness>[0],
  ) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const agents = yield* Agent.Service
          yield* agents.transform((editor) => {
            editor.update(Agent.ID.make("suggest"), (agent) => {
              agent.mode = "primary"
              agent.hidden = true
              agent.system = "You predict replies."
              if (opts.agentModel) agent.model = opts.agentModel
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
              model: {
                providerID: opts.sessionModel.providerID,
                id: opts.sessionModel.id,
                ...(opts.sessionModel.variant ? { variant: opts.sessionModel.variant } : {}),
              },
              version: "test",
            })
            .run()
            .pipe(Effect.orDie)
          const bus = yield* Bus.Service
          const inboxID = SessionMessage.ID.create()
          yield* bus.publish(SessionEvent.InboxEnqueued, {
            sessionID,
            inboxID,
            item: { type: "user", payload: { text: "Status?" }, delivery: "steer" },
          })
          yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID })
          const assistantMessageID = SessionMessage.ID.create()
          yield* bus.publish(SessionEvent.Step.Started, {
            sessionID,
            assistantMessageID,
            agent: Agent.ID.make("build"),
            model: opts.sessionModel,
            started: 0,
          })
          yield* bus.publish(SessionEvent.Text.Started, { sessionID, assistantMessageID, ordinal: 0 })
          yield* bus.publish(SessionEvent.Text.Ended, {
            sessionID,
            assistantMessageID,
            ordinal: 0,
            text: "All tests pass.",
          })
          yield* (yield* SessionSuggest.Service).generate(sessionID)
          return yield* (yield* SessionSuggest.Cache).get(sessionID)
        }).pipe(Effect.provide(buildFallbackHarness(opts))),
      ),
    )

  beforeEach(() => {
    ledger = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "suggest-fb-")), "suggestions.jsonl")
    process.env.OPENCODE_SUGGESTIONS_LEDGER = ledger
  })
  afterEach(() => {
    if (saved === undefined) delete process.env.OPENCODE_SUGGESTIONS_LEDGER
    else process.env.OPENCODE_SUGGESTIONS_LEDGER = saved
  })
  const rows = () =>
    fs.existsSync(ledger)
      ? fs
          .readFileSync(ledger, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>)
      : []

  test("falls back from google-ai-plan#low to antigravity#low before primary#high", async () => {
    const calls: string[] = []
    const cached = await runScenario("ses_fb_ultra_to_ag", {
      catalog: [
        makeInfo("google-ai-plan", "gemini-4-neon", ["low", "medium", "high"]),
        makeInfo("antigravity", "gemini-4-neon", ["low", "medium", "high"]),
      ],
      failProviders: new Set(["google-ai-plan"]),
      agentModel: Model.Ref.make({
        providerID: Provider.ID.make("google-ai-plan"),
        id: Model.ID.make("gemini-4-neon"),
        variant: Model.VariantID.make("low"),
      }),
      sessionModel: Model.Ref.make({
        providerID: Provider.ID.make("antigravity"),
        id: Model.ID.make("gemini-4-neon"),
        variant: Model.VariantID.make("high"),
      }),
      onCall: (key) => calls.push(key),
    })
    expect(calls).toEqual(["google-ai-plan/gemini-4-neon", "antigravity/gemini-4-neon"])
    expect(cached.suggestions).toEqual(["Run the tests", "Check the diff", "Land it"])
    expect(rows()).toHaveLength(1)
    expect(rows()[0]).toMatchObject({
      event: "offered",
      model: "antigravity/gemini-4-neon#low",
      fallback_used: true,
    })
  })

  test("never escalates #low suggestions to claude-opus#high when no safe fallback exists", async () => {
    const calls: string[] = []
    const cached = await runScenario("ses_fb_no_opus", {
      catalog: [
        makeInfo("google-ai-plan", "gemini-4-neon", ["low", "medium", "high"]),
        makeInfo("antigravity", "claude-opus-5-5", ["high"]),
      ],
      failProviders: new Set(["google-ai-plan"]),
      agentModel: Model.Ref.make({
        providerID: Provider.ID.make("google-ai-plan"),
        id: Model.ID.make("gemini-4-neon"),
        variant: Model.VariantID.make("low"),
      }),
      sessionModel: Model.Ref.make({
        providerID: Provider.ID.make("antigravity"),
        id: Model.ID.make("claude-opus-5-5"),
        variant: Model.VariantID.make("high"),
      }),
      onCall: (key) => calls.push(key),
    })
    expect(calls).toEqual(["google-ai-plan/gemini-4-neon"])
    expect(cached.suggestions).toEqual([])
    expect(rows()).toEqual([])
  })

  test("uses antigravity#low when google-ai-plan#low fails at resolution time and marks fallback_used", async () => {
    const calls: string[] = []
    const cached = await runScenario("ses_fb_resolve_time", {
      catalog: [
        makeInfo("google-ai-plan", "gemini-4-neon", ["low", "medium", "high"]),
        makeInfo("antigravity", "gemini-4-neon", ["low", "medium", "high"]),
      ],
      failProviders: new Set(["google-ai-plan:resolve"]),
      agentModel: Model.Ref.make({
        providerID: Provider.ID.make("google-ai-plan"),
        id: Model.ID.make("gemini-4-neon"),
        variant: Model.VariantID.make("low"),
      }),
      sessionModel: Model.Ref.make({
        providerID: Provider.ID.make("antigravity"),
        id: Model.ID.make("gemini-4-neon"),
        variant: Model.VariantID.make("high"),
      }),
      onCall: (key) => calls.push(key),
    })
    expect(calls).toEqual(["antigravity/gemini-4-neon"])
    expect(cached.suggestions).toEqual(["Run the tests", "Check the diff", "Land it"])
    expect(rows()[0]).toMatchObject({
      event: "offered",
      model: "antigravity/gemini-4-neon#low",
      fallback_used: true,
    })
  })
})
