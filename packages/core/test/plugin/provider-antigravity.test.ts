import { describe, expect } from "bun:test"
import { Effect } from "effect"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk"
import { AntigravityACP } from "@opencode/core/plugin/provider/antigravity/antigravity/acp"
import { AntigravityACPClient } from "@opencode/core/plugin/provider/antigravity/antigravity/acp-client"
import { AntigravityCatalog } from "@opencode/core/plugin/provider/antigravity/antigravity/catalog"
import { AntigravityMcpBridge } from "@opencode/core/plugin/provider/antigravity/antigravity/mcp-bridge"
import { AntigravitySession } from "@opencode/core/plugin/provider/antigravity/antigravity/session"
import { makeToolBridge } from "@opencode/core/plugin/provider/antigravity/index"
import { AntigravityLanguageModel } from "@opencode/core/plugin/provider/antigravity/language-model/antigravity-language-model"
import { AntigravityProvider } from "@opencode/core/plugin/provider/antigravity/provider"
import { AntigravitySessionHooks } from "@opencode/core/plugin/provider/antigravity/session-hooks"
import { SystemPart } from "@opencode/ai/effect"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { HostedTools } from "@opencode/core/session/runner/hosted-tools"
import { Session } from "@opencode/core/session"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Fingerprint } from "@opencode/core/plugin/provider/claude-agent/sync/fingerprint"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

// The list the Antigravity CLI reports for a signed-in account.
const models = [
  { slug: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" },
  { slug: "gemini-3.8-flash-medium", name: "Gemini 3.8 Flash (Medium)" },
  { slug: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)" },
  { slug: "claude-sonnet-4-6", name: "Claude Sonnet 4.6 (Thinking)" },
  { slug: "claude-opus-4-6-thinking", name: "Claude Opus 4.6 (Thinking)" },
  { slug: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
]

describe("AntigravityCatalog", () => {
  it.effect("groups the effort levels of one model into a single model", () =>
    Effect.gen(function* () {
      const groups = yield* Effect.sync(() => AntigravityCatalog.group(models))
      expect(groups.length).toBe(4)
      const flash = groups.find((group) => group.id === "gemini-3.8-flash")
      expect(flash?.variants.map((variant) => variant.id)).toEqual(["high", "medium", "low"])
      expect(flash?.variants.map((variant) => variant.slug)).toEqual([
        "gemini-3.8-flash-high",
        "gemini-3.8-flash-medium",
        "gemini-3.8-flash-low",
      ])
      const model = yield* Effect.sync(() => AntigravityCatalog.toModel(flash!))
      expect(String(model.id)).toBe("gemini-3.8-flash")
      expect(model.name).toBe("Gemini 3.8 Flash")
      expect(model.capabilities.input).toEqual(["text", "image"])
      expect(model.variants.map((variant) => String(variant.id))).toEqual(["high", "medium", "low"])
      expect(model.variants.map((variant) => variant.settings?.effort)).toEqual(["high", "medium", "low"])
    }),
  )

  it.effect("keeps a model with one effort level as one model without variants", () =>
    Effect.gen(function* () {
      const groups = yield* Effect.sync(() => AntigravityCatalog.group(models))
      const sonnet = groups.find((group) => group.id === "claude-sonnet-4-6")
      expect(sonnet?.variants.length).toBe(1)
      const model = yield* Effect.sync(() => AntigravityCatalog.toModel(sonnet!))
      expect(String(model.id)).toBe("claude-sonnet-4-6")
      expect(model.name).toBe("Claude Sonnet 4.6 (Thinking)")
      expect(model.variants).toEqual([])
    }),
  )

  it.effect("drops the effort suffix only when the model id ends with it", () =>
    Effect.gen(function* () {
      const groups = yield* Effect.sync(() => AntigravityCatalog.group(models))
      expect(groups.map((group) => group.id)).toEqual([
        "gemini-3.8-flash",
        "claude-sonnet-4-6",
        "claude-opus-4-6",
        "gpt-oss-120b",
      ])
    }),
  )

  it.effect("applies catalog limits before a turn runs and prefers a learned context window", () =>
    Effect.sync(() => {
      const group: AntigravityCatalog.Group = {
        id: "gemini-4-neon",
        name: "Gemini 4 Neon",
        family: "gemini",
        variants: [{ id: "high", slug: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }],
      }
      expect(AntigravityCatalog.toModel(group).limit).toEqual({ context: 200_000, output: 32_000 })
      expect(AntigravityCatalog.toModel(group, { context: 1_048_576, output: 65_536 }).limit).toEqual({
        context: 1_048_576,
        output: 65_536,
      })
      expect(
        AntigravityCatalog.toModel({ ...group, contextWindow: 1_000_000 }, { context: 1_048_576, output: 65_536 })
          .limit,
      ).toEqual({
        context: 1_000_000,
        output: 65_536,
      })
    }),
  )

  it.effect("resolves the id the CLI accepts for a model and an effort", () =>
    Effect.gen(function* () {
      const groups = yield* Effect.sync(() => AntigravityCatalog.group(models))
      expect(AntigravityCatalog.resolveSlug(groups, "gemini-3.8-flash", "low")).toBe("gemini-3.8-flash-low")
      expect(AntigravityCatalog.resolveSlug(groups, "gemini-3.8-flash", "high")).toBe("gemini-3.8-flash-high")
      // The CLI's own default is the highest effort it offers.
      expect(AntigravityCatalog.resolveSlug(groups, "gemini-3.8-flash")).toBe("gemini-3.8-flash-high")
      // A model with one effort level has nothing to choose between.
      expect(AntigravityCatalog.resolveSlug(groups, "claude-opus-4-6")).toBe("claude-opus-4-6-thinking")
      expect(AntigravityCatalog.resolveSlug(groups, "gpt-oss-120b")).toBe("gpt-oss-120b-medium")
      expect(AntigravityCatalog.resolveSlug(groups, "not-a-model")).toBeUndefined()
    }),
  )
  it.effect("renders the agent's answer as text", () =>
    Effect.sync(() => {
      const parts = AntigravityLanguageModel.makeRenderer().push({ kind: "message", text: "hello" })
      expect(parts).toEqual([
        { type: "text-start", id: "text" },
        { type: "text-delta", id: "text", delta: "hello" },
      ])
    }),
  )

  it.effect("keeps text said between tool calls in its own part, in order", () =>
    Effect.sync(() => {
      const renderer = AntigravityLanguageModel.makeRenderer()
      const parts = [
        ...renderer.push({ kind: "thought", text: "plan" }),
        ...renderer.push({ kind: "message", text: "Checking " }),
        ...renderer.push({ kind: "message", text: "sessions." }),
        ...renderer.push({ kind: "tool-call", call: { toolCallId: "call-1", toolName: "run", status: "pending" } }),
        ...renderer.push({ kind: "message", text: "Found it." }),
        ...renderer.push({ kind: "tool-call-update", call: { toolCallId: "call-1", status: "completed" } }),
        ...renderer.push({ kind: "thought", text: "done" }),
        ...renderer.push({ kind: "message", text: "Finished." }),
        ...renderer.end(),
      ]
      expect(
        parts.map((part) => [part.type, "id" in part ? part.id : "toolCallId" in part ? part.toolCallId : undefined]),
      ).toEqual([
        ["reasoning-start", "reasoning"],
        ["reasoning-delta", "reasoning"],
        ["text-start", "text"],
        ["text-delta", "text"],
        ["text-delta", "text"],
        ["reasoning-end", "reasoning"],
        ["text-end", "text"],
        ["tool-input-start", "call-1"],
        ["text-start", "text-1"],
        ["text-delta", "text-1"],
        ["tool-call", "call-1"],
        ["tool-result", "call-1"],
        ["reasoning-start", "reasoning-1"],
        ["reasoning-delta", "reasoning-1"],
        ["text-delta", "text-1"],
        ["reasoning-end", "reasoning-1"],
        ["text-end", "text-1"],
      ])
    }),
  )

  it.effect("reports a tool call once, when it completes, under the name it first had", () =>
    Effect.sync(() => {
      const renderer = AntigravityLanguageModel.makeRenderer()
      const parts = [
        ...renderer.push({
          kind: "tool-call",
          call: { toolCallId: "call-1", toolName: "read_file", status: "pending", title: "read" },
        }),
        ...renderer.push({
          kind: "tool-call-update",
          call: { toolCallId: "call-1", toolName: "Read /tmp/x", args: { Path: "/tmp/x" }, status: "in_progress" },
        }),
        ...renderer.push({ kind: "tool-call-update", call: { toolCallId: "call-1", status: "completed" } }),
        ...renderer.push({ kind: "tool-call-update", call: { toolCallId: "call-1", status: "completed" } }),
        ...renderer.end(),
      ]
      expect(parts.length).toBe(3)
      expect(parts[0]).toEqual({
        type: "tool-input-start",
        id: "call-1",
        toolName: "read_file",
        providerExecuted: true,
      })
      parts.shift()
      expect(parts[0]).toMatchObject({
        type: "tool-call",
        toolCallId: "call-1",
        toolName: "read_file",
        input: JSON.stringify({ Path: "/tmp/x" }),
        providerExecuted: true,
      })
      expect(parts[1]).toMatchObject({
        type: "tool-result",
        toolCallId: "call-1",
        toolName: "read_file",
        isError: false,
      })
    }),
  )

  it.effect("marks a failed tool as an error", () =>
    Effect.sync(() => {
      const renderer = AntigravityLanguageModel.makeRenderer()
      renderer.push({ kind: "tool-call", call: { toolCallId: "call-2", toolName: "write_file", status: "pending" } })
      const parts = renderer.push({ kind: "tool-call-update", call: { toolCallId: "call-2", status: "failed" } })
      expect(parts[1]).toMatchObject({ type: "tool-result", isError: true, result: { status: "failed" } })
    }),
  )

  it.effect("settles a tool still running when the turn ends as incomplete", () =>
    Effect.sync(() => {
      const renderer = AntigravityLanguageModel.makeRenderer()
      expect(
        renderer.push({ kind: "tool-call", call: { toolCallId: "call-3", toolName: "run", status: "pending" } }),
      ).toEqual([{ type: "tool-input-start", id: "call-3", toolName: "run", providerExecuted: true }])
      const parts = renderer.end()
      expect(parts.length).toBe(2)
      expect(parts[1]).toMatchObject({ type: "tool-result", isError: true, result: { status: "incomplete" } })
      expect(renderer.end()).toEqual([])
    }),
  )

  it.effect("maps the CLI's stop reason to a finish reason", () =>
    Effect.sync(() => {
      const unified = (reason: string) => AntigravityLanguageModel.finishReason(reason).unified
      expect(unified("end_turn")).toBe("stop")
      expect(unified("max_tokens")).toBe("length")
      expect(unified("max_turn_requests")).toBe("length")
      expect(unified("refusal")).toBe("content-filter")
      expect(unified("cancelled")).toBe("other")
      expect(AntigravityLanguageModel.finishReason("max_tokens").raw).toBe("max_tokens")
    }),
  )

  it.effect("reads the user's text out of the prompt", () =>
    Effect.sync(() => {
      const text = AntigravityLanguageModel.readPrompt({
        prompt: [
          { role: "system", content: "you are an agent" },
          { role: "user", content: [{ type: "text", text: "say hi" }] },
        ],
      })
      expect(text).toEqual([{ kind: "text", text: "say hi" }])
    }),
  )

  it.effect("passes images in the user's message on as base64, and skips other files", () =>
    Effect.sync(() => {
      const parts = AntigravityLanguageModel.readPrompt({
        prompt: [
          {
            role: "user",
            content: [
              { type: "text", text: "what is this?" },
              { type: "file", mediaType: "image/png", data: new Uint8Array([104, 105]) },
              { type: "file", mediaType: "image/jpeg", data: new URL("data:image/jpeg;base64,AAEC") },
              { type: "file", mediaType: "image/png", data: new URL("https://example.com/a.png") },
              { type: "file", mediaType: "application/pdf", data: new Uint8Array([1]) },
            ],
          },
        ],
      })
      expect(parts).toEqual([
        { kind: "text", text: "what is this?" },
        { kind: "image", data: "aGk=", mimeType: "image/png" },
        { kind: "image", data: "AAEC", mimeType: "image/jpeg" },
        { kind: "text", text: "[image: https://example.com/a.png]" },
      ])
    }),
  )

  it.effect("sends an image on its own, and continues when the message is empty", () =>
    Effect.sync(() => {
      const image = AntigravityLanguageModel.readPrompt({
        prompt: [{ role: "user", content: [{ type: "file", mediaType: "image/gif", data: "R0lG" }] }],
      })
      expect(image).toEqual([{ kind: "image", data: "R0lG", mimeType: "image/gif" }])
      const empty = AntigravityLanguageModel.readPrompt({
        prompt: [{ role: "user", content: [{ type: "text", text: "" }] }],
      })
      expect(empty).toEqual([{ kind: "text", text: "[continue]" }])
    }),
  )

  it.effect("sends a compaction the whole conversation, not just its summary prompt", () =>
    Effect.sync(() => {
      const prompt = [
        { role: "system" as const, content: "you are an agent" },
        { role: "user" as const, content: [{ type: "text" as const, text: "fix the flaky test in foo.ts" }] },
        {
          role: "assistant" as const,
          content: [
            { type: "reasoning" as const, text: "hidden" },
            { type: "text" as const, text: "Looking at foo.ts" },
            { type: "tool-call" as const, toolCallId: "c1", toolName: "read", input: { path: "foo.ts" } },
          ],
        },
        {
          role: "tool" as const,
          content: [
            {
              type: "tool-result" as const,
              toolCallId: "c1",
              toolName: "read",
              output: { type: "text" as const, value: "export const x = 1" },
            },
          ],
        },
        { role: "user" as const, content: [{ type: "text" as const, text: "Write the checkpoint summary." }] },
      ]
      const parts = AntigravityLanguageModel.readPrompt({ prompt }, "compaction")
      expect(parts).toHaveLength(2)
      expect(parts[1]).toEqual({ kind: "text", text: "Write the checkpoint summary." })
      const lead = parts[0]
      if (lead.kind !== "text") throw new Error("expected text")
      // The summary prompt asks it to leave OpenCode's instructions out, so they are not sent.
      expect(lead.text).not.toContain("you are an agent")
      expect(lead.text).toContain("[User]: fix the flaky test in foo.ts")
      expect(lead.text).toContain('[Assistant]: Looking at foo.ts\n[tool call read]: {"path":"foo.ts"}')
      expect(lead.text).toContain("[Tool]: [tool result read]: export const x = 1")
      expect(lead.text).not.toContain("hidden")
      expect(lead.text).not.toContain("Write the checkpoint summary.")
      // A primary turn continues the CLI's own conversation, so it still sends only the latest message.
      expect(AntigravityLanguageModel.readPrompt({ prompt }, "primary")).toEqual([
        { kind: "text", text: "Write the checkpoint summary." },
      ])
      expect(AntigravityLanguageModel.readPrompt({ prompt })).toEqual([
        { kind: "text", text: "Write the checkpoint summary." },
      ])
    }),
  )

  it.effect("keeps only the agent's last message for a request outside the conversation", () =>
    Effect.sync(() => {
      const renderer = AntigravityLanguageModel.makeRenderer({ finalOnly: true })
      const pushed = [
        ...renderer.push({ kind: "thought", text: "plan" }),
        ...renderer.push({ kind: "message", text: "## Objective\n" }),
        ...renderer.push({ kind: "message", text: "- first" }),
        ...renderer.push({ kind: "context", used: 10, size: 100 }),
        ...renderer.push({ kind: "thought", text: "again" }),
        ...renderer.push({ kind: "message", text: "## Objective\n" }),
        ...renderer.push({ kind: "message", text: "- final" }),
      ]
      expect(pushed.filter((part) => part.type === "text-delta")).toEqual([])
      expect(renderer.end()).toEqual([
        { type: "text-start", id: "text" },
        { type: "text-delta", id: "text", delta: "## Objective\n- final" },
        { type: "reasoning-end", id: "reasoning" },
        { type: "text-end", id: "text" },
      ])
      const live = AntigravityLanguageModel.makeRenderer()
      expect(live.push({ kind: "message", text: "hi" })).toEqual([
        { type: "text-start", id: "text" },
        { type: "text-delta", id: "text", delta: "hi" },
      ])
      expect(live.end()).toEqual([{ type: "text-end", id: "text" }])
    }),
  )

  it.effect("seeds a compacted history, whose summary sits right before the latest message", () =>
    Effect.promise(async () => {
      const request = await primaryRequest([
        { role: "system", content: "OpenCode tool instructions" },
        { role: "user", content: [{ type: "text", text: "Summary: the code word is PELICAN-42" }] },
        { role: "user", content: [{ type: "text", text: "What was the code word?" }] },
      ])
      expect(request.prompt).toEqual([{ kind: "text", text: "What was the code word?" }])
      const seed = (request.seed?.() ?? []).map((part) => (part.kind === "text" ? part.text : "")).join("\n")
      expect(seed).toContain("PELICAN-42")
      expect(seed.endsWith("What was the code word?")).toBe(true)
    }),
  )

  it.effect("does not seed a first message", () =>
    Effect.promise(async () => {
      const request = await primaryRequest([
        { role: "system", content: "OpenCode tool instructions" },
        { role: "user", content: [{ type: "text", text: "hello" }] },
      ])
      expect(request.seed).toBeUndefined()
    }),
  )

  it.effect("keeps a seen message its own group when the next message follows an empty reply", () =>
    Effect.promise(async () => {
      const first = { role: "user" as const, content: [{ type: "text" as const, text: "remember PELICAN-42" }] }
      const reply = { role: "assistant" as const, content: [{ type: "text" as const, text: "OK" }] }
      const empty = { role: "user" as const, content: [{ type: "text" as const, text: "/compact" }] }
      const next = { role: "user" as const, content: [{ type: "text" as const, text: "what was it?" }] }
      const before = (await primaryRequest([first, reply, empty])).history?.() ?? []
      const after = (await primaryRequest([first, reply, empty, next])).history?.(before) ?? []
      expect(after.slice(0, before.length)).toEqual([...before])
      expect(after.length).toBe(before.length + 1)
    }),
  )

  it.effect("fingerprints a primary turn's history and can render it without OpenCode's instructions", () =>
    Effect.promise(async () => {
      let seen: AntigravitySession.Request | undefined
      const model = new AntigravityLanguageModel.Model("gemini-3.8-flash", {
        run: async (request) => {
          seen = request
          return { stopReason: "end_turn", usage: undefined, context: undefined }
        },
      })
      const result = await model.doStream({
        headers: {
          [AntigravityLanguageModel.SESSION_HEADER]: "ses_a",
          [AntigravityLanguageModel.KIND_HEADER]: "primary",
        },
        prompt: [
          { role: "system", content: "OpenCode tool instructions" },
          { role: "user", content: [{ type: "text", text: "first" }] },
          { role: "assistant", content: [{ type: "text", text: "answer" }] },
          { role: "user", content: [{ type: "text", text: "second" }] },
        ],
      })
      const reader = result.stream.getReader()
      while (!(await reader.read()).done) {}
      expect(seen?.prompt).toEqual([{ kind: "text", text: "second" }])
      expect(seen?.history?.()).toHaveLength(3)
      const seed = seen?.seed?.() ?? []
      const text = seed.map((part) => (part.kind === "text" ? part.text : "")).join("\n")
      expect(text).toContain("[User]: first")
      expect(text).toContain("[Assistant]: answer")
      expect(text.endsWith("second")).toBe(true)
      expect(text).not.toContain("OpenCode tool instructions")
    }),
  )

  it.effect("sends a lone request with no history as its task alone", () =>
    Effect.sync(() => {
      const parts = AntigravityLanguageModel.readPrompt(
        { prompt: [{ role: "user", content: [{ type: "text", text: "title this" }] }] },
        "title",
      )
      expect(parts).toEqual([{ kind: "text", text: "title this" }])
    }),
  )

  it.effect("reports the agent's context count as input, not the turn's summed usage", () =>
    Effect.sync(() => {
      const summed = { input: 900_000, output: 50, thought: 7, cacheRead: 800_000, cacheWrite: 0, total: 1_700_057 }
      const reported = AntigravityLanguageModel.usage({ usage: summed, context: 42_000 })
      expect(reported.inputTokens).toEqual({ total: 42_000, noCache: 42_000, cacheRead: 0, cacheWrite: 0 })
      expect(reported.outputTokens).toEqual({ total: 50, text: 50, reasoning: 7 })
      const unknown = AntigravityLanguageModel.usage({ usage: summed, context: undefined })
      expect(unknown.inputTokens).toEqual({ total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 })
    }),
  )

  it.effect("ignores context updates when rendering", () =>
    Effect.sync(() => {
      expect(AntigravityLanguageModel.makeRenderer().push({ kind: "context", used: 10, size: 100 })).toEqual([])
    }),
  )

  it.effect("truncates oversized history tool payloads while preserving short ones", () =>
    Effect.sync(() => {
      const encoder = new TextEncoder()
      const shortInput = { path: "short.ts" }
      const shortOutput = "export const ok = true"
      const longInput = { content: `INPUT_HEAD_${"a".repeat(AntigravityLanguageModel.MAX_TOOL_BYTES * 3)}_INPUT_TAIL` }
      const longOutput = `OUTPUT_HEAD_${"b".repeat(AntigravityLanguageModel.MAX_TOOL_BYTES * 3)}_OUTPUT_TAIL`
      const parts = AntigravityLanguageModel.readRequest(
        [
          {
            role: "assistant",
            content: [
              { type: "tool-call", toolCallId: "c1", toolName: "read", input: shortInput },
              { type: "tool-call", toolCallId: "c2", toolName: "write", input: longInput },
            ],
          },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: "c1",
                toolName: "read",
                output: { type: "text", value: shortOutput },
              },
              {
                type: "tool-result",
                toolCallId: "c2",
                toolName: "write",
                output: { type: "text", value: longOutput },
              },
            ],
          },
          { role: "user", content: [{ type: "text", text: "What happened?" }] },
        ],
        { instructions: false },
      )
      expect(parts).toHaveLength(2)
      expect(parts[1]).toEqual({ kind: "text", text: "What happened?" })
      const lead = parts[0]
      if (lead.kind !== "text") throw new Error("expected text")
      expect(lead.text).toContain(`[tool call read]: ${JSON.stringify(shortInput)}`)
      expect(lead.text).toContain(`[tool result read]: ${shortOutput}`)
      expect(lead.text).toContain("INPUT_HEAD_")
      expect(lead.text).not.toContain("_INPUT_TAIL")
      expect(lead.text).toContain("OUTPUT_HEAD_")
      expect(lead.text).not.toContain("_OUTPUT_TAIL")
      expect(lead.text.split("\n...[truncated]").length - 1).toBe(2)
      expect(encoder.encode(lead.text).byteLength).toBeLessThan(AntigravityLanguageModel.MAX_TOOL_BYTES * 3)
    }),
  )

  it.effect("caps >400 KB multi-turn history to newest turns while preserving instructions and latest task", () =>
    Effect.sync(() => {
      const encoder = new TextEncoder()
      const turns = Array.from({ length: 44 }, (_, index) => {
        const tag = `TURN_${String(index).padStart(2, "0")}`
        return {
          role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
          content: [{ type: "text" as const, text: `${tag} ${"x".repeat(10_000)}` }],
        }
      })
      const latest = "LATEST_USER_TASK_MUST_SURVIVE"
      const prompt = [
        { role: "system" as const, content: "SYSTEM_INSTRUCTIONS_MUST_SURVIVE" },
        ...turns,
        { role: "user" as const, content: [{ type: "text" as const, text: latest }] },
      ]
      const parts = AntigravityLanguageModel.readRequest(prompt, { instructions: true })
      const totalBytes = parts.reduce(
        (sum, part) => sum + (part.kind === "text" ? encoder.encode(part.text).byteLength : 0),
        0,
      )
      expect(totalBytes).toBeLessThanOrEqual(AntigravityLanguageModel.MAX_REQUEST_BYTES)
      expect(parts[parts.length - 1]).toEqual({ kind: "text", text: latest })
      const lead = parts[0]
      if (lead.kind !== "text") throw new Error("expected text")
      expect(lead.text).toContain("<instructions>\nSYSTEM_INSTRUCTIONS_MUST_SURVIVE\n</instructions>")
      expect(lead.text).toContain("[earlier conversation omitted]")
      expect(lead.text).toContain("TURN_43")
      expect(lead.text).toContain("TURN_42")
      expect(lead.text).not.toContain("TURN_00")
      expect(lead.text).not.toContain("TURN_01")
      expect(lead.text.indexOf("TURN_42")).toBeLessThan(lead.text.indexOf("TURN_43"))
    }),
  )

  it.effect("trims an oversized single newest history message without dropping the latest user message", () =>
    Effect.sync(() => {
      const encoder = new TextEncoder()
      const latest = "Keep this latest prompt intact."
      const huge = `START_MARKER_${"z".repeat(AntigravityLanguageModel.MAX_REQUEST_BYTES * 2)}_END_MARKER`
      const singleParts = AntigravityLanguageModel.readRequest(
        [
          { role: "assistant", content: [{ type: "text", text: huge }] },
          { role: "user", content: [{ type: "text", text: latest }] },
        ],
        { instructions: false },
      )
      const singleBytes = singleParts.reduce(
        (sum, part) => sum + (part.kind === "text" ? encoder.encode(part.text).byteLength : 0),
        0,
      )
      expect(singleBytes).toBeLessThanOrEqual(AntigravityLanguageModel.MAX_REQUEST_BYTES)
      expect(singleParts[singleParts.length - 1]).toEqual({ kind: "text", text: latest })
      const singleLead = singleParts[0]
      if (singleLead.kind !== "text") throw new Error("expected text")
      expect(singleLead.text).toContain("START_MARKER_")
      expect(singleLead.text).toContain("_END_MARKER")
      expect(singleLead.text).toContain("...[truncated]")

      const multiParts = AntigravityLanguageModel.readRequest(
        [
          { role: "user", content: [{ type: "text", text: "EARLIER_USER_TURN_KEPT" }] },
          { role: "assistant", content: [{ type: "text", text: huge }] },
          { role: "user", content: [{ type: "text", text: latest }] },
        ],
        { instructions: false },
      )
      const multiBytes = multiParts.reduce(
        (sum, part) => sum + (part.kind === "text" ? encoder.encode(part.text).byteLength : 0),
        0,
      )
      expect(multiBytes).toBeLessThanOrEqual(AntigravityLanguageModel.MAX_REQUEST_BYTES)
      expect(multiParts[multiParts.length - 1]).toEqual({ kind: "text", text: latest })
      const multiLead = multiParts[0]
      if (multiLead.kind !== "text") throw new Error("expected text")
      expect(multiLead.text).toContain("[earlier conversation omitted]")
      expect(multiLead.text).toContain("EARLIER_USER_TURN_KEPT")
      expect(multiLead.text).toContain("START_MARKER_")
      expect(multiLead.text).toContain("_END_MARKER")
    }),
  )

  it.effect("keeps the user's requests when one long reply alone exceeds the room left", () =>
    Effect.sync(() => {
      // A summary after a restart once saw only "[earlier conversation omitted]" and the restart notice: the last
      // reply did not fit beside the instructions, and the walk from the newest entry stopped there.
      const encoder = new TextEncoder()
      const prompt = [
        { role: "system" as const, content: `INSTRUCTIONS ${"i".repeat(70_000)}` },
        { role: "user" as const, content: [{ type: "text" as const, text: "FIRST_REQUEST improve tidy" }] },
        { role: "assistant" as const, content: [{ type: "text" as const, text: `PLAN_REPLY ${"p".repeat(30_000)}` }] },
        { role: "user" as const, content: [{ type: "text" as const, text: "SECOND_REQUEST all of the above" }] },
        {
          role: "assistant" as const,
          content: [{ type: "text" as const, text: `LONG_REPLY_HEAD ${"w".repeat(100_000)} LONG_REPLY_TAIL` }],
        },
        { role: "user" as const, content: [{ type: "text" as const, text: "RESTART_NOTICE continue" }] },
        { role: "user" as const, content: [{ type: "text" as const, text: "SUMMARIZE_TASK" }] },
      ]
      const parts = AntigravityLanguageModel.readRequest(prompt)
      const total = parts.reduce(
        (sum, part) => sum + (part.kind === "text" ? encoder.encode(part.text).byteLength : 0),
        0,
      )
      expect(total).toBeLessThanOrEqual(AntigravityLanguageModel.MAX_REQUEST_BYTES)
      expect(parts[parts.length - 1]).toEqual({ kind: "text", text: "SUMMARIZE_TASK" })
      const lead = parts[0]
      if (lead.kind !== "text") throw new Error("expected text")
      const order = ["FIRST_REQUEST", "SECOND_REQUEST", "LONG_REPLY_TAIL", "RESTART_NOTICE"].map((tag) =>
        lead.text.indexOf(tag),
      )
      expect(order.every((index) => index >= 0)).toBe(true)
      expect([...order].sort((a, b) => a - b)).toEqual(order)
      expect(lead.text).toContain("[earlier conversation omitted]")
    }),
  )

  it.effect("never splits multi-byte UTF-8 characters or surrogate pairs at trim boundaries", () =>
    Effect.sync(() => {
      const encoder = new TextEncoder()
      const decoder = new TextDecoder()
      const wellFormed = (text: string) => decoder.decode(encoder.encode(text)) === text
      for (const pad of [0, 1, 2, 3]) {
        const prefix = "a".repeat(pad)
        const toolPayload = `${prefix}${"🚀".repeat(600)}${"中".repeat(400)}`
        const toolParts = AntigravityLanguageModel.readRequest(
          [
            {
              role: "tool",
              content: [
                {
                  type: "tool-result",
                  toolCallId: "utf8",
                  toolName: "read",
                  output: { type: "text", value: toolPayload },
                },
              ],
            },
            { role: "user", content: [{ type: "text", text: "ok" }] },
          ],
          { instructions: false },
        )
        const toolLead = toolParts[0]
        if (toolLead.kind !== "text") throw new Error("expected text")
        expect(toolLead.text).toContain("\n...[truncated]")
        expect(wellFormed(toolLead.text)).toBe(true)

        const hugeUtf8 = `${prefix}${"😀".repeat(60_000)}${"漢".repeat(20_000)}${prefix}`
        const historyParts = AntigravityLanguageModel.readRequest(
          [
            { role: "assistant", content: [{ type: "text", text: hugeUtf8 }] },
            { role: "user", content: [{ type: "text", text: "latest" }] },
          ],
          { instructions: false },
        )
        const totalBytes = historyParts.reduce(
          (sum, part) => sum + (part.kind === "text" ? encoder.encode(part.text).byteLength : 0),
          0,
        )
        expect(totalBytes).toBeLessThanOrEqual(AntigravityLanguageModel.MAX_REQUEST_BYTES)
        const historyLead = historyParts[0]
        if (historyLead.kind !== "text") throw new Error("expected text")
        expect(wellFormed(historyLead.text)).toBe(true)
      }
    }),
  )
})

const permissionRequest = (
  toolCall: Partial<RequestPermissionRequest["toolCall"]>,
  options: RequestPermissionRequest["options"] = [
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "reject", name: "Reject", kind: "reject_once" },
  ],
): RequestPermissionRequest => ({ sessionId: "cli-1", toolCall: { toolCallId: "t", ...toolCall }, options })

async function primaryRequest(prompt: Parameters<AntigravityLanguageModel.Model["doStream"]>[0]["prompt"]) {
  let seen: AntigravitySession.Request | undefined
  const model = new AntigravityLanguageModel.Model("gemini-3.8-flash", {
    run: async (request) => {
      seen = request
      return { stopReason: "end_turn", usage: undefined, context: undefined }
    },
  })
  const result = await model.doStream({
    headers: {
      [AntigravityLanguageModel.SESSION_HEADER]: "ses_a",
      [AntigravityLanguageModel.KIND_HEADER]: "primary",
    },
    prompt,
  })
  const reader = result.stream.getReader()
  while (!(await reader.read()).done) {}
  if (!seen) throw new Error("no request")
  return seen
}

describe("AntigravitySession permissions", () => {
  it.effect("maps the agent's tool kinds onto OpenCode's permission actions", () =>
    Effect.sync(() => {
      const edit = AntigravitySession.toPermission(
        permissionRequest({ kind: "edit", title: "edit", locations: [{ path: "/repo/a.ts" }] }),
      )
      expect(edit).toMatchObject({ action: "edit", resources: ["/repo/a.ts"] })
      const shell = AntigravitySession.toPermission(
        permissionRequest({ kind: "execute", title: "run", rawInput: { command: ["git", "status"] } }),
      )
      expect(shell).toMatchObject({ action: "bash", resources: ["git status"] })
      expect(AntigravitySession.toPermission(permissionRequest({ kind: "search", title: "find" }))).toMatchObject({
        action: "grep",
        resources: ["find"],
      })
      expect(AntigravitySession.toPermission(permissionRequest({}))).toMatchObject({
        action: "antigravity",
        resources: ["*"],
      })
    }),
  )

  it.effect("answers with an allow option when allowed and a reject option otherwise", () =>
    Effect.sync(() => {
      const request = permissionRequest({ kind: "edit" })
      expect(AntigravitySession.choose(request, true)).toEqual({ outcome: { outcome: "selected", optionId: "allow" } })
      expect(AntigravitySession.choose(request, false)).toEqual({
        outcome: { outcome: "selected", optionId: "reject" },
      })
      expect(AntigravitySession.choose(permissionRequest({}, []), true)).toEqual({ outcome: { outcome: "cancelled" } })
    }),
  )
})

interface FakeCLI {
  readonly connection: AntigravitySession.Connection
  readonly calls: string[]
  /** The text of each prompt, in order. */
  readonly sent: string[]
  readonly permission: () => AntigravityACP.Options["permission"]
  readonly die: () => void
}

const fakeCLI = (
  index: number,
  permission: AntigravityACP.Options["permission"],
  onPrompt?: (cli: FakeCLI, sessionId: string) => Promise<void>,
): FakeCLI => {
  let opened = 0
  let exit!: () => void
  const calls: string[] = []
  const sent: string[] = []
  const closed = new Promise<void>((resolve) => (exit = resolve))
  const cli: FakeCLI = {
    calls,
    sent,
    permission: () => permission,
    die: () => exit(),
    connection: {
      closed,
      newSession: async () => {
        opened += 1
        const sessionId = `cli${index}-s${opened}`
        calls.push(`new ${sessionId}`)
        return {
          sessionId,
          models: models.map((model) => ({ slug: model.slug, name: model.name })),
          currentModel: "gemini-3.8-flash-high",
        }
      },
      setModel: async (sessionId, modelId) => {
        calls.push(`model ${sessionId} ${modelId}`)
      },
      closeSession: async (sessionId) => {
        calls.push(`close ${sessionId}`)
      },
      prompt: async (sessionId, prompt) => {
        calls.push(`prompt ${sessionId}`)
        sent.push(prompt.map((part) => (part.kind === "text" ? part.text : `[${part.kind}]`)).join(" "))
        await onPrompt?.(cli, sessionId)
        return { stopReason: "end_turn", usage: undefined, context: undefined }
      },
      close: async () => {
        calls.push("exit")
      },
    },
  }
  return cli
}

const sessions = (
  options: Partial<AntigravitySession.Options> = {},
  onPrompt?: (cli: FakeCLI, sessionId: string) => Promise<void>,
) => {
  const clis: FakeCLI[] = []
  const session = AntigravitySession.make({
    directory: "/repo",
    ...options,
    connect: async (acp) => {
      const cli = fakeCLI(clis.length + 1, acp.permission, onPrompt)
      clis.push(cli)
      return cli.connection
    },
  })
  return { session, clis }
}

const signal = new AbortController().signal
const turn = (sessionID: string | undefined, model = "gemini-3.8-flash", effort?: string) => ({
  sessionID,
  kind: sessionID === undefined ? undefined : "primary",
  agent: "build",
  model,
  effort,
  prompt: [{ kind: "text" as const, text: "hi" }],
})

const until = async (done: () => boolean) => {
  const deadline = performance.now() + 2_000
  while (!done()) {
    if (performance.now() > deadline) throw new Error("timed out waiting")
    await Bun.sleep(2)
  }
}

/** A directory that was there when the CLI started and is gone at every later check. */
const once = (first: boolean) => {
  let asked = false
  return () => {
    if (asked) return !first
    asked = true
    return first
  }
}

// Answers the ACP handshake, then stays up through a closed stdin and SIGTERM.
const STUBBORN_CLI = `
process.on("SIGTERM", () => {})
setInterval(() => {}, 1000)
process.stdin.on("data", (chunk) => {
  const request = JSON.parse(String(chunk))
  console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: 1, agentCapabilities: {} } }))
})
`

describe("AntigravitySession", () => {
  it.effect("keeps one CLI conversation per OpenCode session and switches its model only on a change", () =>
    Effect.promise(async () => {
      const { session, clis } = sessions()
      await session.run(turn("ses_a"), () => {}, signal)
      await session.run(turn("ses_a"), () => {}, signal)
      await session.run(turn("ses_b", "gemini-3.8-flash", "low"), () => {}, signal)
      await session.run(turn("ses_a", "claude-opus-4-6"), () => {}, signal)
      expect(clis.length).toBe(1)
      expect(clis[0].calls).toEqual([
        "new cli1-s1",
        "prompt cli1-s1",
        "prompt cli1-s1",
        "new cli1-s2",
        "model cli1-s2 gemini-3.8-flash-low",
        "prompt cli1-s2",
        "model cli1-s1 claude-opus-4-6-thinking",
        "prompt cli1-s1",
      ])
    }),
  )

  it.effect("runs a request outside a session in a conversation it closes afterwards", () =>
    Effect.promise(async () => {
      const { session, clis } = sessions()
      await session.run(turn(undefined), () => {}, signal)
      expect(clis[0].calls).toEqual(["new cli1-s1", "prompt cli1-s1", "close cli1-s1"])
    }),
  )

  it.effect("closes the conversation of a deleted session", () =>
    Effect.promise(async () => {
      const { session, clis } = sessions()
      await session.run(turn("ses_a"), () => {}, signal)
      await session.remove("ses_a")
      await session.run(turn("ses_a"), () => {}, signal)
      expect(clis[0].calls).toEqual(["new cli1-s1", "prompt cli1-s1", "close cli1-s1", "new cli1-s2", "prompt cli1-s2"])
    }),
  )

  it.effect("starts a new CLI after the old one exits", () =>
    Effect.promise(async () => {
      const { session, clis } = sessions()
      await session.run(turn("ses_a"), () => {}, signal)
      clis[0].die()
      await clis[0].connection.closed
      await Promise.resolve()
      await session.run(turn("ses_a"), () => {}, signal)
      expect(clis.length).toBe(2)
      expect(clis[1].calls).toEqual(["new cli2-s1", "prompt cli2-s1"])
    }),
  )

  it.effect("closes an idle CLI, and seeds the history into a new one on the next turn", () =>
    Effect.promise(async () => {
      const { session, clis } = sessions({ idleTimeoutMs: 20 })
      const step = (history: string[]) => ({
        ...turn("ses_a"),
        prompt: [{ kind: "text" as const, text: "latest" }],
        history: () => history,
        ...(history.length > 1 ? { seed: () => [{ kind: "text" as const, text: "whole history" }] } : {}),
      })
      await session.run(step(["u1"]), () => {}, signal)
      expect(clis[0].calls).not.toContain("exit")
      await until(() => clis[0].calls.includes("exit"))
      await session.run(step(["u1", "a1", "u2"]), () => {}, signal)
      expect(clis.length).toBe(2)
      expect(clis[1].calls).toEqual(["new cli2-s1", "prompt cli2-s1"])
      expect(clis[1].sent).toEqual(["whole history"])
      await session.close()
    }),
  )

  it.effect("starts a new CLI for a turn that arrives while the idle one is still closing", () =>
    Effect.promise(async () => {
      const closing = Promise.withResolvers<void>()
      const clis: FakeCLI[] = []
      const session = AntigravitySession.make({
        directory: "/repo",
        idleTimeoutMs: 20,
        connect: async (acp) => {
          const cli = fakeCLI(clis.length + 1, acp.permission)
          clis.push(cli)
          return {
            ...cli.connection,
            close: async () => {
              await cli.connection.close()
              await closing.promise
            },
          }
        },
      })
      await session.run(turn("ses_a"), () => {}, signal)
      await until(() => clis[0].calls.includes("exit"))
      await session.run(turn("ses_a"), () => {}, signal)
      expect(clis[1].calls).toEqual(["new cli2-s1", "prompt cli2-s1"])
      // The old CLI's exit does not take the new one with it.
      closing.resolve()
      clis[0].die()
      await Bun.sleep(0)
      await session.run(turn("ses_a"), () => {}, signal)
      expect(clis.length).toBe(2)
      await session.close()
    }),
  )

  it.effect("never closes the CLI during a turn, and waits the whole idle time after the last one", () =>
    Effect.promise(async () => {
      const gates = new Map([
        ["cli1-s1", Promise.withResolvers<void>()],
        ["cli1-s2", Promise.withResolvers<void>()],
      ])
      const { session, clis } = sessions(
        { idleTimeoutMs: 40, missingDirectoryCheckMs: 5, directoryExists: once(true) },
        (_cli, sessionId) => gates.get(sessionId)!.promise,
      )
      const first = session.run(turn("ses_a"), () => {}, signal)
      const second = session.run(turn("ses_b"), () => {}, signal)
      await Bun.sleep(100)
      expect(clis[0].calls).not.toContain("exit")
      // One turn ending does not make the CLI idle while another runs.
      gates.get("cli1-s1")!.resolve()
      await first
      await Bun.sleep(100)
      expect(clis[0].calls).not.toContain("exit")
      gates.get("cli1-s2")!.resolve()
      await second
      expect(clis[0].calls).not.toContain("exit")
      await until(() => clis[0].calls.includes("exit"))
      expect(clis.length).toBe(1)
    }),
  )

  it.effect("restarts the idle time after each turn", () =>
    Effect.promise(async () => {
      const { session, clis } = sessions({ idleTimeoutMs: 200 })
      await session.run(turn("ses_a"), () => {}, signal)
      await Bun.sleep(120)
      await session.run(turn("ses_a"), () => {}, signal)
      const ended = performance.now()
      await until(() => clis[0].calls.includes("exit"))
      expect(performance.now() - ended).toBeGreaterThan(180)
      expect(clis.length).toBe(1)
    }),
  )

  it.effect("closes an idle CLI early once its directory is deleted", () =>
    Effect.promise(async () => {
      let exists = true
      const { session, clis } = sessions({ missingDirectoryCheckMs: 10, directoryExists: () => exists })
      await session.refresh()
      await Bun.sleep(50)
      expect(clis[0].calls).not.toContain("exit")
      exists = false
      await until(() => clis[0].calls.includes("exit"))
    }),
  )

  it.effect("keeps the CLI of a directory that never existed", () =>
    Effect.promise(async () => {
      const { session, clis } = sessions({ missingDirectoryCheckMs: 5, directoryExists: () => false })
      await session.run(turn("ses_a"), () => {}, signal)
      await Bun.sleep(50)
      expect(clis[0].calls).not.toContain("exit")
      await session.close()
    }),
  )

  it.effect("keeps an idle CLI when both checks are off", () =>
    Effect.promise(async () => {
      const { session, clis } = sessions({
        idleTimeoutMs: 0,
        missingDirectoryCheckMs: 0,
        directoryExists: once(true),
      })
      await session.run(turn("ses_a"), () => {}, signal)
      await Bun.sleep(50)
      expect(clis[0].calls).not.toContain("exit")
      await session.close()
    }),
  )

  it.effect("stops both idle checks on close", () =>
    Effect.promise(async () => {
      let checks = 0
      const { session, clis } = sessions({
        idleTimeoutMs: 30,
        missingDirectoryCheckMs: 5,
        directoryExists: () => {
          checks += 1
          return true
        },
      })
      await session.run(turn("ses_a"), () => {}, signal)
      await session.close()
      const before = checks
      await Bun.sleep(80)
      expect(checks).toBe(before)
      expect(clis[0].calls.filter((call) => call === "exit")).toEqual(["exit"])
    }),
  )

  it.effect("kills a CLI that ignores SIGTERM, and closes only once", () =>
    Effect.promise(async () => {
      const client = await AntigravityACPClient.Client.start({
        command: process.execPath,
        args: ["-e", STUBBORN_CLI],
        killGraceMs: 50,
      })
      const first = client.close()
      expect(client.close()).toBe(first)
      await first
      await client.closed
    }),
  )

  it.effect("passes --gemini-dir when OPENCODE_AGY_GEMINI_DIR exists and omits it when missing", () =>
    Effect.promise(async () => {
      const { mkdtempSync, rmSync } = await import("node:fs")
      const { tmpdir } = await import("node:os")
      const { join } = await import("node:path")
      const dir = mkdtempSync(join(tmpdir(), "opencode-agy-dir-"))
      const prev = process.env.OPENCODE_AGY_GEMINI_DIR
      try {
        process.env.OPENCODE_AGY_GEMINI_DIR = dir
        expect(AntigravityACPClient.defaultAcpArgs()).toEqual(["acp", "--gemini-dir", dir])
        process.env.OPENCODE_AGY_GEMINI_DIR = join(dir, "does-not-exist")
        expect(AntigravityACPClient.defaultAcpArgs()).toEqual(["acp"])
      } finally {
        if (prev === undefined) delete process.env.OPENCODE_AGY_GEMINI_DIR
        else process.env.OPENCODE_AGY_GEMINI_DIR = prev
        rmSync(dir, { recursive: true, force: true })
      }
    }),
  )

  it.effect("passes OPENCODE_ACP=1 in the spawned CLI environment", () =>
    Effect.promise(async () => {
      const envCli = `
process.stdin.on("data", (chunk) => {
  const request = JSON.parse(String(chunk))
  console.log(JSON.stringify({
    jsonrpc: "2.0",
    id: request.id,
    result: {
      protocolVersion: 1,
      agentCapabilities: {},
      agentInfo: { name: process.env.OPENCODE_ACP ?? "missing", version: "1" },
    },
  }))
})
`
      const client = await AntigravityACPClient.Client.start({
        command: process.execPath,
        args: ["-e", envCli],
        killGraceMs: 50,
      })
      try {
        expect(client.agent.name).toBe("1")
      } finally {
        await client.close()
        await client.closed
      }
    }),
  )

  it.effect(
    "sends the whole history to a conversation that has not seen it, and only the latest message otherwise",
    () =>
      Effect.promise(async () => {
        const { session, clis } = sessions()
        const step = (history: string[]) => ({
          ...turn("ses_a"),
          prompt: [{ kind: "text" as const, text: "latest" }],
          history: () => history,
          ...(history.length > 1 ? { seed: () => [{ kind: "text" as const, text: "whole history" }] } : {}),
        })
        // A new session has no history to send.
        await session.run(step(["u1"]), () => {}, signal)
        // The conversation holds everything before the latest message.
        await session.run(step(["u1", "a1", "u2"]), () => {}, signal)
        // A compaction rewrote the history: a new conversation gets all of it, though the summary and the latest
        // message form one group.
        await session.run(
          { ...step(["summary+u3"]), seed: () => [{ kind: "text" as const, text: "whole history" }] },
          () => {},
          signal,
        )
        await session.run(step(["summary+u3", "a3", "u4"]), () => {}, signal)
        expect(clis[0].calls).toEqual([
          "new cli1-s1",
          "prompt cli1-s1",
          "prompt cli1-s1",
          "close cli1-s1",
          "new cli1-s2",
          "prompt cli1-s2",
          "prompt cli1-s2",
        ])
        expect(clis[0].sent).toEqual(["latest", "latest", "whole history", "latest"])

        // After the CLI restarts, the session's next turn sends the history it lost.
        clis[0].die()
        await clis[0].connection.closed
        await Promise.resolve()
        await session.run(step(["summary+u3", "a3", "u4", "a4", "u5"]), () => {}, signal)
        expect(clis[1].sent).toEqual(["whole history"])
      }),
  )

  it.effect("writes a compaction in the conversation that holds the history, then moves on", () =>
    Effect.promise(async () => {
      const { session, clis } = sessions()
      const step = (history: string[]) => ({
        ...turn("ses_a"),
        prompt: [{ kind: "text" as const, text: "latest" }],
        history: () => history,
        ...(history.length > 1 ? { seed: () => [{ kind: "text" as const, text: "whole history" }] } : {}),
      })
      const inlined: Array<readonly string[]> = []
      const compaction = (history: string[]) => ({
        ...turn("ses_a"),
        kind: "compaction",
        prompt: [{ kind: "text" as const, text: "transcript and summary prompt" }],
        history: () => history,
        inline: (seen: readonly string[]) => {
          inlined.push(seen)
          return [{ kind: "text" as const, text: "summary prompt" }]
        },
      })
      // With no conversation yet, a compaction runs in one of its own.
      await session.run(compaction(["u0", "p"]), () => {}, signal)
      await session.run(step(["u1"]), () => {}, signal)
      await session.run(step(["u1", "a1", "u2"]), () => {}, signal)
      await session.run(compaction(["u1", "a1", "u2", "a2", "p"]), () => {}, signal)
      // The summary replaced the history, and the spent conversation is not continued.
      await session.run(
        { ...step(["summary+u3"]), seed: () => [{ kind: "text" as const, text: "whole history" }] },
        () => {},
        signal,
      )
      expect(clis[0].calls).toEqual([
        "new cli1-s1",
        "prompt cli1-s1",
        "close cli1-s1",
        "new cli1-s2",
        "prompt cli1-s2",
        "prompt cli1-s2",
        "prompt cli1-s2",
        "close cli1-s2",
        "new cli1-s3",
        "prompt cli1-s3",
      ])
      expect(clis[0].sent).toEqual([
        "transcript and summary prompt",
        "latest",
        "latest",
        "summary prompt",
        "whole history",
      ])
      // The turn is built from what the conversation had seen before it.
      expect(inlined).toEqual([["u1", "a1", "u2"]])
    }),
  )

  it.effect("falls back to a fresh conversation when the history moved on", () =>
    Effect.promise(async () => {
      const { session, clis } = sessions()
      await session.run(
        { ...turn("ses_a"), prompt: [{ kind: "text" as const, text: "latest" }], history: () => ["u1", "a1", "u2"] },
        () => {},
        signal,
      )
      // A background summary covers an earlier prefix, which the conversation's history does not match.
      await session.run(
        {
          ...turn("ses_a"),
          kind: "compaction",
          prompt: [{ kind: "text" as const, text: "transcript and summary prompt" }],
          history: () => ["u1", "p"],
          inline: () => [{ kind: "text" as const, text: "summary prompt" }],
        },
        () => {},
        signal,
      )
      expect(clis[0].sent).toEqual(["latest", "transcript and summary prompt"])
      expect(clis[0].calls).toEqual(["new cli1-s1", "prompt cli1-s1", "new cli1-s2", "prompt cli1-s2", "close cli1-s2"])
    }),
  )

  it.effect("sends a compaction's pending messages inline as conversation, with the summary prompt as the task", () =>
    Effect.promise(async () => {
      const requests: AntigravitySession.Request[] = []
      const model = new AntigravityLanguageModel.Model("gemini-3.8-flash", {
        run: async (request) => {
          requests.push(request)
          return { stopReason: "end_turn", usage: undefined, context: undefined }
        },
      })
      const send = async (prompt: LanguageModelV3Prompt, kind = "compaction") => {
        const result = await model.doStream({
          headers: {
            [AntigravityLanguageModel.SESSION_HEADER]: "ses_a",
            [AntigravityLanguageModel.KIND_HEADER]: kind,
          },
          prompt,
        })
        const reader = result.stream.getReader()
        while (!(await reader.read()).done) {}
        return requests.at(-1)!
      }
      const text = (value: string) => ({ role: "user" as const, content: [{ type: "text" as const, text: value }] })
      const history: LanguageModelV3Prompt = [
        { role: "system", content: "OpenCode tool instructions" },
        text("first"),
        { role: "assistant", content: [{ type: "text", text: "answer" }] },
      ]
      // The primary turn that sent "first" is all the conversation was told; the agent wrote "answer" itself.
      const seen = Fingerprint.groups(history.slice(0, 2)).map((group) => group.hash)

      // A question that arrived as the compaction started is conversation to carry forward, not the task.
      const first = await send([...history, text("What should we do next?"), text("SUMMARY PROMPT")])
      const parts = first.inline?.(seen)
      expect(parts).toHaveLength(2)
      expect(parts?.[1]).toEqual({ kind: "text", text: "SUMMARY PROMPT" })
      const lead = parts?.[0]
      if (lead?.kind !== "text") throw new Error("expected text")
      expect(lead.text).toContain("<pending-messages>\n[User]: What should we do next?\n</pending-messages>")
      expect(lead.text).toContain("not requests to act on now")
      expect(lead.text).not.toContain("SUMMARY PROMPT")
      expect(first.history?.(seen)).toHaveLength(3)
      expect(first.seed).toBeUndefined()

      // The retry's conversation already holds the question, the summary prompt and the missed reply, so only the
      // reminder goes.
      const held = first.history!(seen)
      const retry = await send([...history, text("What should we do next?"), text("SUMMARY PROMPT"), text("NUDGE")])
      expect(retry.history?.(held).slice(0, held.length)).toEqual([...held])
      expect(retry.inline?.(held)).toEqual([{ kind: "text", text: "NUDGE" }])

      // With nothing pending, the summary prompt goes alone.
      const plain = await send([...history, text("SUMMARY PROMPT")])
      expect(plain.inline?.(seen)).toEqual([{ kind: "text", text: "SUMMARY PROMPT" }])
    }),
  )

  it.effect("leaves OpenCode's instructions out of a fresh compaction transcript", () =>
    Effect.sync(() => {
      const prompt: LanguageModelV3Prompt = [
        { role: "system", content: "OpenCode tool instructions" },
        { role: "user", content: [{ type: "text", text: "first" }] },
        { role: "assistant", content: [{ type: "text", text: "answer" }] },
        { role: "user", content: [{ type: "text", text: "SUMMARY PROMPT" }] },
      ]
      const compaction = AntigravityLanguageModel.readPrompt({ prompt }, "compaction")
      expect(compaction.at(-1)).toEqual({ kind: "text", text: "SUMMARY PROMPT" })
      const lead = compaction[0]
      if (lead.kind !== "text") throw new Error("expected text")
      expect(lead.text).toContain("[User]: first")
      expect(lead.text).not.toContain("OpenCode tool instructions")
      const title = AntigravityLanguageModel.readPrompt({ prompt }, "title")[0]
      if (title.kind !== "text") throw new Error("expected text")
      expect(title.text).toContain("OpenCode tool instructions")
    }),
  )

  it.effect("keeps the opening checkpoint when an oversized history is capped", () =>
    Effect.sync(() => {
      const encoder = new TextEncoder()
      const turns = Array.from({ length: 44 }, (_, index) => ({
        role: index % 2 === 0 ? ("assistant" as const) : ("user" as const),
        content: [{ type: "text" as const, text: `TURN_${String(index).padStart(2, "0")} ${"x".repeat(10_000)}` }],
      }))
      const parts = AntigravityLanguageModel.readRequest(
        [
          {
            role: "user",
            content: [{ type: "text", text: `<conversation-checkpoint>\nCHECKPOINT_MARK ${"c".repeat(20_000)}` }],
          },
          ...turns,
          { role: "user", content: [{ type: "text", text: "SUMMARY PROMPT" }] },
        ],
        { instructions: false },
      )
      const total = parts.reduce(
        (sum, part) => sum + (part.kind === "text" ? encoder.encode(part.text).byteLength : 0),
        0,
      )
      expect(total).toBeLessThanOrEqual(AntigravityLanguageModel.MAX_REQUEST_BYTES)
      expect(parts.at(-1)).toEqual({ kind: "text", text: "SUMMARY PROMPT" })
      const lead = parts[0]
      if (lead.kind !== "text") throw new Error("expected text")
      expect(lead.text).toContain("CHECKPOINT_MARK")
      expect(lead.text.indexOf("CHECKPOINT_MARK")).toBeLessThan(lead.text.indexOf("[earlier conversation omitted]"))
      expect(lead.text).toContain("TURN_43")
      expect(lead.text).not.toContain("TURN_00")
    }),
  )

  it.effect("checks the agent's permission requests against the turn's OpenCode session", () =>
    Effect.promise(async () => {
      const checks: AntigravitySession.PermissionCheck[] = []
      const answers: unknown[] = []
      const { session } = sessions(
        {
          assert: async (check) => {
            checks.push(check)
            return check.action !== "bash"
          },
        },
        async (cli, sessionId) => {
          const ask = cli.permission()!
          answers.push(await ask({ ...permissionRequest({ kind: "edit", title: "edit" }), sessionId }))
          answers.push(await ask({ ...permissionRequest({ kind: "execute", title: "rm" }), sessionId }))
          answers.push(await ask(permissionRequest({ kind: "edit" })))
        },
      )
      await session.run(turn("ses_a"), () => {}, signal)
      expect(checks.map((check) => [check.sessionID, check.agent, check.action])).toEqual([
        ["ses_a", "build", "edit"],
        ["ses_a", "build", "bash"],
      ])
      expect(answers).toEqual([
        { outcome: { outcome: "selected", optionId: "allow" } },
        { outcome: { outcome: "selected", optionId: "reject" } },
        { outcome: { outcome: "selected", optionId: "reject" } },
      ])
    }),
  )

  it.effect("reports a changed model list once", () =>
    Effect.promise(async () => {
      const reported: number[] = []
      const { session } = sessions({ onModels: (groups) => reported.push(groups.length) })
      await session.run(turn("ses_a"), () => {}, signal)
      await session.run(turn("ses_b"), () => {}, signal)
      expect(reported).toEqual([4])
      expect(session.groups().length).toBe(4)
    }),
  )

  it.effect("learns a model's context window from a turn and keeps it across CLI restarts", () =>
    Effect.promise(async () => {
      const updates: Array<number | undefined> = []
      const clis: FakeCLI[] = []
      const session = AntigravitySession.make({
        directory: "/repo",
        onModels: (groups) => updates.push(groups.find((group) => group.id === "gemini-3.8-flash")?.contextWindow),
        connect: async (acp) => {
          const base = fakeCLI(clis.length + 1, acp.permission)
          const wrapped: FakeCLI = {
            ...base,
            connection: {
              ...base.connection,
              prompt: async (sessionId, prompt, onUpdate, abort) => {
                const res = await base.connection.prompt(sessionId, prompt, onUpdate, abort)
                return { ...res, contextWindow: 1_048_576 }
              },
            },
          }
          clis.push(wrapped)
          return wrapped.connection
        },
      })
      await session.run(turn("ses_a"), () => {}, signal)
      await session.run(turn("ses_a"), () => {}, signal)
      clis[0].die()
      await Promise.resolve()
      await session.run(turn("ses_b"), () => {}, signal)
      expect(updates).toEqual([undefined, 1_048_576])
      expect(session.groups().find((group) => group.id === "gemini-3.8-flash")?.contextWindow).toBe(1_048_576)
    }),
  )

  it.effect("borrows catalog context limits on registration and persists learned windows", () =>
    Effect.gen(function* () {
      const store = new Map<string, unknown>()
      const providers = yield* Provider.Service
      const modelsSvc = yield* Model.Service
      const ctx = {
        provider: { transform: providers.transform },
        storage: {
          get: (key: string) => Effect.sync(() => store.get(key)),
          set: (key: string, value: unknown) =>
            Effect.sync(() => {
              store.set(key, value)
            }),
        },
      } as unknown as Context
      const initial: AntigravityCatalog.Group[] = [
        {
          id: "gemini-4-neon",
          name: "Gemini 4 Neon",
          family: "gemini",
          variants: [{ id: "high", slug: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }],
        },
        {
          id: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          family: "claude",
          variants: [{ id: "medium", slug: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" }],
        },
        {
          id: "gemini-pro-orchestrator",
          name: "Orchestrator",
          family: "gemini",
          variants: [{ id: "neon", slug: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" }],
          contextWindow: 1_048_576,
        },
      ]
      yield* AntigravityProvider.remember(ctx, initial)
      const restored = AntigravityProvider.groups(yield* AntigravityProvider.cached(ctx))
      expect(restored.find((group) => group.id === "gemini-pro-orchestrator")?.contextWindow).toBe(1_048_576)
      expect(restored.find((group) => group.id === "gemini-4-neon")?.contextWindow).toBeUndefined()

      yield* providers.transform((editor) => {
        editor.remove(AntigravityProvider.ID)
        editor.add({
          info: Provider.Info.empty(Provider.ID.google),
          models: [
            {
              ...Model.Info.default(Provider.ID.google, Model.ID.make("gemini-4-neon")),
              limit: { context: 1_048_576, output: 65_536 },
            },
          ],
        })
        editor.add({
          info: Provider.Info.empty(Provider.ID.anthropic),
          models: [
            {
              ...Model.Info.default(Provider.ID.anthropic, Model.ID.make("claude-opus-5-5")),
              limit: { context: 1_000_000, output: 128_000 },
            },
          ],
        })
      })
      yield* AntigravityProvider.register(ctx, () => restored)
      const neon = yield* modelsSvc.get(AntigravityProvider.ID, Model.ID.make("gemini-4-neon"))
      const opus = yield* modelsSvc.get(AntigravityProvider.ID, Model.ID.make("claude-opus-5-5"))
      const orch = yield* modelsSvc.get(AntigravityProvider.ID, Model.ID.make("gemini-pro-orchestrator"))
      expect(neon?.limit).toEqual({ context: 1_048_576, output: 65_536 })
      expect(opus?.limit).toEqual({ context: 1_000_000, output: 128_000 })
      expect(orch?.limit.context).toBe(1_048_576)
    }),
  )

  it.effect("normalizes all mcp_opencode_* tool calls (including dotted names) into native OpenCode parts", () =>
    Effect.sync(() => {
      const offered: AntigravityACP.OpenCodeTool[] = [
        { name: "subagent", description: "Spawn subagent", inputSchema: { type: "object", properties: {} } },
        { name: "execute", description: "Run Code Mode", inputSchema: { type: "object", properties: {} } },
        {
          name: "github.create_issue",
          description: "Create GitHub issue",
          inputSchema: { type: "object", properties: { toolSummary: { type: "string" } } },
        },
      ]
      const renderer = AntigravityLanguageModel.makeRenderer({ tools: offered })
      const dottedMcp = `${AntigravityACP.MCP_TOOL_PREFIX}${AntigravityACP.shortToolName("github.create_issue")}`
      const parts = [
        ...renderer.push({
          kind: "tool-call",
          call: {
            toolCallId: "call-sub-1",
            toolName: AntigravityACP.ACP_SUBAGENT_TOOL,
            args: {
              agent: "general",
              description: "Fix parser bug",
              prompt: "Implement the fix and run tests.",
              toolSummary: "Delegate fix to general",
            },
            status: "in_progress",
            title: `Run ${AntigravityACP.ACP_SUBAGENT_TOOL}`,
          },
        }),
        ...renderer.push({
          kind: "tool-call-update",
          call: {
            toolCallId: "call-sub-1",
            toolName: AntigravityACP.ACP_SUBAGENT_TOOL,
            status: "completed",
            title: `Run ${AntigravityACP.ACP_SUBAGENT_TOOL}`,
          },
        }),
        ...renderer.push({
          kind: "tool-call",
          call: {
            toolCallId: "call-exec-1",
            toolName: `${AntigravityACP.MCP_TOOL_PREFIX}execute`,
            args: { code: "return 42", toolSummary: "Run snippet" },
            status: "completed",
            title: `Run ${AntigravityACP.MCP_TOOL_PREFIX}execute`,
          },
        }),
        ...renderer.push({
          kind: "tool-call",
          call: {
            toolCallId: "call-gh-1",
            toolName: dottedMcp,
            args: { title: "Bug", toolSummary: "kept because declared in schema" },
            status: "completed",
            title: `Run ${dottedMcp}`,
          },
        }),
      ]
      expect(parts).toEqual([
        { type: "tool-input-start", id: "call-sub-1", toolName: "subagent", providerExecuted: true },
        {
          type: "tool-call",
          toolCallId: "call-sub-1",
          toolName: "subagent",
          input: JSON.stringify({
            agent: "general",
            description: "Fix parser bug",
            prompt: "Implement the fix and run tests.",
          }),
          providerExecuted: true,
        },
        {
          type: "tool-result",
          toolCallId: "call-sub-1",
          toolName: "subagent",
          result: { status: "completed", title: "Fix parser bug" },
          isError: false,
        },
        { type: "tool-input-start", id: "call-exec-1", toolName: "execute", providerExecuted: true },
        {
          type: "tool-call",
          toolCallId: "call-exec-1",
          toolName: "execute",
          input: JSON.stringify({ code: "return 42" }),
          providerExecuted: true,
        },
        {
          type: "tool-result",
          toolCallId: "call-exec-1",
          toolName: "execute",
          result: { status: "completed", title: "execute" },
          isError: false,
        },
        { type: "tool-input-start", id: "call-gh-1", toolName: "github.create_issue", providerExecuted: true },
        {
          type: "tool-call",
          toolCallId: "call-gh-1",
          toolName: "github.create_issue",
          input: JSON.stringify({ title: "Bug", toolSummary: "kept because declared in schema" }),
          providerExecuted: true,
        },
        {
          type: "tool-result",
          toolCallId: "call-gh-1",
          toolName: "github.create_issue",
          result: { status: "completed", title: "github.create_issue" },
          isError: false,
        },
      ])
    }),
  )

  it.effect("resolves OpenCode tools whether or not agy inserts its 8-hex server suffix", () =>
    Effect.sync(() => {
      const longName = "github.create_issue_with_a_really_long_descriptive_name_for_testing"
      const offered: AntigravityACP.OpenCodeTool[] = [
        { name: "execute", description: "Run Code Mode", inputSchema: { type: "object", properties: {} } },
        { name: "subagent", description: "Spawn subagent", inputSchema: { type: "object", properties: {} } },
        { name: longName, description: "Long", inputSchema: { type: "object", properties: {} } },
        { name: "deadbeef_tool", description: "Hex-looking name", inputSchema: { type: "object", properties: {} } },
      ]
      const resolve = (name: string) => AntigravityACP.resolveOpenCodeTool(name, offered)?.name
      const longShort = AntigravityACP.shortToolName(longName)
      expect(longShort).not.toBe(longName)

      expect(resolve("mcp_opencode_execute")).toBe("execute")
      expect(resolve("mcp_opencode_5ddde4b8_execute")).toBe("execute")
      expect(resolve(AntigravityACP.ACP_SUBAGENT_TOOL)).toBe("subagent")
      expect(resolve("mcp_opencode_5ddde4b8_subagent")).toBe("subagent")
      expect(resolve(`mcp_opencode_${longShort}`)).toBe(longName)
      expect(resolve(`mcp_opencode_5ddde4b8_${longShort}`)).toBe(longName)
      // An offered name that itself looks like a server suffix wins over stripping it.
      expect(resolve("mcp_opencode_deadbeef_tool")).toBe("deadbeef_tool")
      expect(resolve("mcp_opencode_5ddde4b8_deadbeef_tool")).toBe("deadbeef_tool")

      expect(resolve("mcp_other_5ddde4b8_execute")).toBeUndefined()
      expect(resolve("mcp_opencode_5ddde4b8_unknown")).toBeUndefined()
      expect(resolve("execute")).toBeUndefined()

      expect(AntigravityACP.openCodeToolShortName("mcp_opencode_5ddde4b8_question")).toBe("question")
      expect(AntigravityACP.openCodeToolShortName("mcp_opencode_question")).toBe("question")
      // Only exactly 8 lowercase hex chars count as the server suffix.
      expect(AntigravityACP.openCodeToolShortName("mcp_opencode_5ddde4b_execute")).toBe("5ddde4b_execute")
      expect(AntigravityACP.openCodeToolShortName("mcp_other_5ddde4b8_execute")).toBeUndefined()
    }),
  )

  it.effect("normalizes suffixed mcp_opencode_<hash>_* tool calls into native OpenCode parts", () =>
    Effect.sync(() => {
      const offered: AntigravityACP.OpenCodeTool[] = [
        { name: "subagent", description: "Spawn subagent", inputSchema: { type: "object", properties: {} } },
        { name: "execute", description: "Run Code Mode", inputSchema: { type: "object", properties: {} } },
      ]
      const renderer = AntigravityLanguageModel.makeRenderer({ tools: offered })
      const parts = [
        ...renderer.push({
          kind: "tool-call",
          call: {
            toolCallId: "call-exec-h",
            toolName: "mcp_opencode_5ddde4b8_execute",
            args: { code: "return 42", toolSummary: "Run snippet" },
            status: "in_progress",
            title: "Run mcp_opencode_5ddde4b8_execute",
          },
        }),
        ...renderer.push({
          kind: "tool-call-update",
          call: {
            toolCallId: "call-exec-h",
            toolName: "mcp_opencode_5ddde4b8_execute",
            status: "completed",
            title: "Run mcp_opencode_5ddde4b8_execute",
          },
        }),
        ...renderer.push({
          kind: "tool-call",
          call: {
            toolCallId: "call-sub-h",
            toolName: "mcp_opencode_5ddde4b8_subagent",
            args: { agent: "general", description: "Fix it", prompt: "Go", toolSummary: "Delegate" },
            status: "completed",
            title: "Run mcp_opencode_5ddde4b8_subagent",
          },
        }),
        // An OpenCode tool the turn did not offer still loses both prefix and server suffix.
        ...renderer.push({
          kind: "tool-call",
          call: {
            toolCallId: "call-q-h",
            toolName: "mcp_opencode_5ddde4b8_question",
            args: { questions: [], toolSummary: "Ask" },
            status: "completed",
            title: "Run mcp_opencode_5ddde4b8_question",
          },
        }),
        ...renderer.push({
          kind: "tool-call",
          call: {
            toolCallId: "call-other",
            toolName: "mcp_other_5ddde4b8_execute",
            args: { code: "x", toolSummary: "kept" },
            status: "completed",
            title: "Run other",
          },
        }),
        ...renderer.end(),
      ]
      expect(parts).toEqual([
        { type: "tool-input-start", id: "call-exec-h", toolName: "execute", providerExecuted: true },
        {
          type: "tool-call",
          toolCallId: "call-exec-h",
          toolName: "execute",
          input: JSON.stringify({ code: "return 42" }),
          providerExecuted: true,
        },
        {
          type: "tool-result",
          toolCallId: "call-exec-h",
          toolName: "execute",
          result: { status: "completed", title: "execute" },
          isError: false,
        },
        { type: "tool-input-start", id: "call-sub-h", toolName: "subagent", providerExecuted: true },
        {
          type: "tool-call",
          toolCallId: "call-sub-h",
          toolName: "subagent",
          input: JSON.stringify({ agent: "general", description: "Fix it", prompt: "Go" }),
          providerExecuted: true,
        },
        {
          type: "tool-result",
          toolCallId: "call-sub-h",
          toolName: "subagent",
          result: { status: "completed", title: "Fix it" },
          isError: false,
        },
        { type: "tool-input-start", id: "call-q-h", toolName: "question", providerExecuted: true },
        {
          type: "tool-call",
          toolCallId: "call-q-h",
          toolName: "question",
          input: JSON.stringify({ questions: [] }),
          providerExecuted: true,
        },
        {
          type: "tool-result",
          toolCallId: "call-q-h",
          toolName: "question",
          result: { status: "completed", title: "question" },
          isError: false,
        },
        { type: "tool-input-start", id: "call-other", toolName: "mcp_other_5ddde4b8_execute", providerExecuted: true },
        {
          type: "tool-call",
          toolCallId: "call-other",
          toolName: "mcp_other_5ddde4b8_execute",
          input: JSON.stringify({ code: "x", toolSummary: "kept" }),
          providerExecuted: true,
        },
        {
          type: "tool-result",
          toolCallId: "call-other",
          toolName: "mcp_other_5ddde4b8_execute",
          result: { status: "completed", title: "Run other" },
          isError: false,
        },
      ])
    }),
  )

  it.effect("system prompt names OpenCode tools without assuming an unsuffixed MCP prefix", () =>
    Effect.sync(() => {
      const prompt = AntigravityLanguageModel.buildSystemPromptAppend([
        { name: "execute", description: "Run Code Mode", inputSchema: { type: "object", properties: {} } },
        { name: "subagent", description: "Spawn subagent", inputSchema: { type: "object", properties: {} } },
      ])
      expect(prompt).toContain("MCP server (execute, subagent)")
      expect(prompt).toContain("mcp_opencode_<id>_execute")
      expect(prompt).not.toContain("mcp_opencode_subagent")
      expect(prompt).toContain("tools.shell({ command, workdir })")
      expect(prompt).toContain("run_command")
      expect(prompt).toContain("OPENCODE_ACP=1")
      expect(prompt).toContain("opencode-pty")
      expect(prompt).toContain("under 9 KB")
    }),
  )

  it.effect("omits tools.shell guidance when execute is not offered", () =>
    Effect.sync(() => {
      const prompt = AntigravityLanguageModel.buildSystemPromptAppend([
        { name: "subagent", description: "Spawn subagent", inputSchema: { type: "object", properties: {} } },
      ])
      expect(prompt).toContain("MCP server (subagent)")
      expect(prompt).not.toContain("tools.shell")
      expect(prompt).not.toContain("run_command")
    }),
  )

  it.effect("appends about 100 KB of instructions whole", () =>
    Effect.sync(() => {
      expect(AntigravityLanguageModel.MAX_SYSTEM_APPEND_BYTES).toBe(128_000)
      const entries = [
        { key: "core/codemode", text: `CODEMODE_START ${"c".repeat(10_000)} CODEMODE_END` },
        { key: "core/skill-guidance", text: `SKILLS_START ${"s".repeat(40_000)} SKILLS_END` },
        { key: "core/instructions", text: `AGENTS_START ${"a".repeat(50_000)} AGENTS_END` },
      ]
      const prompt = AntigravityLanguageModel.buildSystemPromptAppend(appendTools, "You review code.", entries) ?? ""
      for (const entry of entries) expect(prompt).toContain(entry.text)
      expect(prompt).toContain("You review code.")
      expect(prompt).not.toContain("[truncated]")
      expect(prompt.indexOf("CODEMODE_START")).toBeLessThan(prompt.indexOf("SKILLS_START"))
      expect(prompt.indexOf("SKILLS_START")).toBeLessThan(prompt.indexOf("AGENTS_START"))
    }),
  )

  it.effect("trims the skill catalog before the user's instructions, Code Mode or the role", () =>
    Effect.sync(() => {
      const entries = [
        { key: "core/codemode", text: `CODEMODE_START ${"c".repeat(10_000)} CODEMODE_END` },
        { key: "core/skill-guidance", text: `SKILLS_START ${"s".repeat(90_000)} SKILLS_END` },
        { key: "core/instructions", text: `AGENTS_START ${"a".repeat(40_000)} AGENTS_END` },
        { key: "core/cwd-instructions", text: `CWD_START ${"d".repeat(5_000)} CWD_END` },
      ]
      const prompt = AntigravityLanguageModel.buildSystemPromptAppend(appendTools, "You review code.", entries) ?? ""
      expect(utf8(prompt)).toBeLessThanOrEqual(AntigravityLanguageModel.MAX_SYSTEM_APPEND_BYTES)
      expect(prompt).toContain("<runtime_info>")
      expect(prompt).toContain("# Agent role (from OpenCode)\nYou review code.")
      expect(prompt).toContain(entries[0].text)
      expect(prompt).toContain(entries[2].text)
      expect(prompt).toContain(entries[3].text)
      expect(prompt).toContain("SKILLS_START")
      expect(prompt).not.toContain("SKILLS_END")
      expect(prompt.indexOf("SKILLS_START")).toBeLessThan(prompt.indexOf("AGENTS_START"))
    }),
  )

  it.effect("keeps the head of instructions that alone exceed the budget", () =>
    Effect.sync(() => {
      const entries = [
        { key: "core/skill-guidance", text: `SKILLS_START ${"s".repeat(40_000)}` },
        { key: "core/instructions", text: `AGENTS_START ${"a".repeat(200_000)} AGENTS_END` },
      ]
      const prompt = AntigravityLanguageModel.buildSystemPromptAppend(appendTools, "You review code.", entries) ?? ""
      expect(utf8(prompt)).toBeLessThanOrEqual(AntigravityLanguageModel.MAX_SYSTEM_APPEND_BYTES)
      expect(prompt).toContain("<runtime_info>")
      expect(prompt).toContain("You review code.")
      expect(prompt).toContain("AGENTS_START")
      expect(prompt).not.toContain("AGENTS_END")
      expect(prompt).not.toContain("SKILLS_START")
    }),
  )

  it.effect("warns with the byte count, the cap and the cut block keys when over the cap", () =>
    Effect.sync(() => {
      const warnings: Array<{ message: string; fields: Record<string, unknown> }> = []
      const entries = [
        { key: "core/codemode", text: `CODEMODE_START ${"c".repeat(20_000)} CODEMODE_END` },
        { key: "core/skill-guidance", text: `SKILLS_START ${"s".repeat(40_000)} SKILLS_END` },
        { key: "core/instructions", text: `AGENTS_START ${"a".repeat(120_000)} AGENTS_END` },
      ]
      const prompt =
        AntigravityLanguageModel.buildSystemPromptAppend(appendTools, "You review code.", entries, (message, fields) =>
          warnings.push({ message, fields }),
        ) ?? ""
      const role = "# Agent role (from OpenCode)\nYou review code."
      const runtime = prompt.slice(0, prompt.indexOf(role) - 2)
      const bytes = [runtime, role, ...entries.map((entry) => entry.text)].reduce(
        (total, text, index) => total + utf8(text) + (index > 0 ? 2 : 0),
        0,
      )
      expect(warnings).toEqual([
        {
          message: AntigravityLanguageModel.SYSTEM_APPEND_TRIM_WARNING,
          fields: {
            bytes,
            cap: 128_000,
            fittedBytes: utf8(prompt),
            trimmed: ["core/codemode"],
            dropped: ["core/skill-guidance"],
          },
        },
      ])
      expect(bytes).toBeGreaterThan(128_000)
      expect(prompt).toContain(entries[2].text)
      expect(prompt).toContain("CODEMODE_START")
      expect(prompt).not.toContain("CODEMODE_END")
      expect(prompt).not.toContain("SKILLS_START")
    }),
  )

  it.effect("does not warn under the cap", () =>
    Effect.sync(() => {
      const warnings: unknown[] = []
      const entries = [
        { key: "core/codemode", text: `CODEMODE_START ${"c".repeat(10_000)} CODEMODE_END` },
        { key: "core/skill-guidance", text: `SKILLS_START ${"s".repeat(40_000)} SKILLS_END` },
        { key: "core/instructions", text: `AGENTS_START ${"a".repeat(50_000)} AGENTS_END` },
      ]
      const prompt =
        AntigravityLanguageModel.buildSystemPromptAppend(appendTools, "You review code.", entries, (...args) =>
          warnings.push(args),
        ) ?? ""
      expect(utf8(prompt)).toBeLessThanOrEqual(128_000)
      for (const entry of entries) expect(prompt).toContain(entry.text)
      expect(warnings).toEqual([])
    }),
  )

  it.effect("passes the model's warn dependency to the trim", () =>
    Effect.promise(async () => {
      const warnings: Array<Record<string, unknown>> = []
      const model = new AntigravityLanguageModel.Model("gemini-3.8-flash", {
        run: async () => ({ stopReason: "end_turn", usage: undefined, context: undefined }),
        warn: (_message, fields) => warnings.push(fields),
      })
      const result = await model.doStream({
        headers: {
          [AntigravityLanguageModel.SESSION_HEADER]: "ses_trim",
          [AntigravityLanguageModel.KIND_HEADER]: "primary",
        },
        providerOptions: {
          [Provider.ID.antigravity]: {
            [AntigravityLanguageModel.INSTRUCTIONS_OPTION]: [
              { key: "core/instructions", text: `AGENTS_START ${"a".repeat(200_000)}` },
            ],
          },
        },
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      } as Parameters<AntigravityLanguageModel.Model["doStream"]>[0])
      const reader = result.stream.getReader()
      while (!(await reader.read()).done) {}
      expect(warnings.length).toBe(1)
      expect(warnings[0]?.trimmed).toEqual(["core/instructions"])
      expect(warnings[0]?.cap).toBe(128_000)
    }),
  )

  it.effect("stays within the budget for multi-byte text", () =>
    Effect.sync(() => {
      const prompt =
        AntigravityLanguageModel.buildSystemPromptAppend(appendTools, "é".repeat(10_000), [
          { key: "core/instructions", text: "日本".repeat(30_000) },
          { key: "core/skill-guidance", text: "🙂".repeat(30_000) },
        ]) ?? ""
      expect(utf8(prompt)).toBeLessThanOrEqual(AntigravityLanguageModel.MAX_SYSTEM_APPEND_BYTES)
      expect(prompt).not.toContain("\uFFFD")
    }),
  )

  it.effect("still accepts instructions as one string", () =>
    Effect.promise(async () => {
      expect(AntigravityLanguageModel.buildSystemPromptAppend([], undefined, "  PLAIN RULES  ")).toBe("PLAIN RULES")
      const big = `HEAD_MARKER ${"x".repeat(200_000)}`
      const trimmed = AntigravityLanguageModel.buildSystemPromptAppend([], undefined, big) ?? ""
      expect(trimmed.startsWith("HEAD_MARKER")).toBe(true)
      expect(utf8(trimmed)).toBeLessThanOrEqual(AntigravityLanguageModel.MAX_SYSTEM_APPEND_BYTES)
      expect((await appendFor("STRING RULES"))?.endsWith("STRING RULES")).toBe(true)
    }),
  )

  it.effect("reads keyed instructions from provider options", () =>
    Effect.promise(async () => {
      const append = await appendFor([
        { key: "core/codemode", text: "CODEMODE" },
        { key: "core/instructions", text: "AGENTS" },
        { key: 7, text: "BAD" },
      ])
      expect(append?.endsWith("CODEMODE\n\nAGENTS")).toBe(true)
      expect(append).not.toContain("BAD")
    }),
  )

  it.effect("forwards keyed instructions, except the date and environment Antigravity writes itself", () =>
    Effect.sync(() => {
      const entries = AntigravitySessionHooks.collectInstructions([
        SystemPart.make("OPENCODE-PROMPT"),
        {
          ...SystemPart.make("JOINED-INSTRUCTIONS"),
          metadata: {
            experimental: {
              instructions: [
                { key: "core/skill-guidance", text: "SKILLS" },
                { key: "core/date", text: "DATE" },
                { key: "core/environment", text: "ENVIRONMENT" },
                { key: "core/instructions", text: "AGENTS" },
              ],
            },
          },
        },
        SystemPart.make("PLUGIN-PART"),
      ])
      expect(entries).toEqual([
        { key: "core/skill-guidance", text: "SKILLS" },
        { key: "core/instructions", text: "AGENTS" },
        { key: "plugin", text: "PLUGIN-PART" },
      ])
    }),
  )

  it.effect("serves all OpenCode tools over loopback MCP, maps dotted names, supports images, and revokes tokens", () =>
    Effect.promise(async () => {
      const received: Array<{ sessionID: string; name: string; input: Record<string, unknown> }> = []
      const bridge = await AntigravityMcpBridge.start({
        call: async (sessionID, name, input) => {
          received.push({ sessionID, name, input })
          if (name === "execute") {
            return {
              content: [
                { type: "text", text: "ran code mode" },
                { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
              ],
            }
          }
          return { content: [{ type: "text", text: `called:${name}` }] }
        },
      })
      try {
        const tools: AntigravityACP.OpenCodeTool[] = [
          {
            name: "execute",
            description: "Run Code Mode JavaScript",
            inputSchema: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
          },
          {
            name: "subagent",
            description: "Spawn OpenCode subagent",
            inputSchema: { type: "object", properties: { agent: { type: "string" } } },
          },
          {
            name: "mcp.custom/tool",
            description: "External MCP tool",
            inputSchema: {
              $schema: "https://json-schema.org/draft/2020-12/schema",
              type: "object",
              properties: { q: { type: "string" }, tags: { type: "array" } },
            },
          },
        ]
        const reg = bridge.register({ sessionID: "ses_parent", tools })
        const rpc = async (url: string, body: unknown) =>
          fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          })

        const initRes = await rpc(reg.url, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
        expect(initRes.status).toBe(200)
        expect(((await initRes.json()) as { result: { serverInfo: { name: string } } }).result.serverInfo.name).toBe(
          "opencode",
        )

        const notifRes = await rpc(reg.url, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
        expect(notifRes.status).toBe(202)

        const listRes = await rpc(reg.url, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })
        const listJson = (await listRes.json()) as {
          result: { tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> }
        }
        const customShort = AntigravityACP.shortToolName("mcp.custom/tool")
        expect(listJson.result.tools.map((tool) => tool.name)).toEqual(["execute", "subagent", customShort])
        const customSchema = listJson.result.tools[2]?.inputSchema as {
          $schema?: unknown
          properties?: { tags?: { items?: unknown } }
        }
        expect(customSchema.$schema).toBeUndefined()
        expect(customSchema.properties?.tags?.items).toEqual({ type: "object", properties: {} })

        const execRes = await rpc(reg.url, {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "execute",
            arguments: { code: "return 1 + 1", toolSummary: "Compute sum" },
          },
        })
        const execJson = (await execRes.json()) as {
          result: {
            content: Array<{ type: string; text?: string; mimeType?: string; data?: string }>
            isError?: boolean
          }
        }
        expect(execJson.result.isError).toBeUndefined()
        expect(execJson.result.content).toEqual([
          { type: "text", text: "ran code mode" },
          { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
        ])

        const customRes = await rpc(reg.url, {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: customShort, arguments: { q: "hi" } },
        })
        const customJson = (await customRes.json()) as { result: { content: Array<{ text: string }> } }
        expect(customJson.result.content[0]?.text).toBe("called:mcp.custom/tool")

        expect(received).toEqual([
          { sessionID: "ses_parent", name: "execute", input: { code: "return 1 + 1" } },
          { sessionID: "ses_parent", name: "mcp.custom/tool", input: { q: "hi" } },
        ])

        bridge.revoke(reg.token)
        const revokedRes = await rpc(reg.url, { jsonrpc: "2.0", id: 5, method: "tools/list", params: {} })
        expect(revokedRes.status).toBe(404)
      } finally {
        await bridge.close()
      }
    }),
  )

  it.effect("capExecuteText leaves <=8000 B unchanged and truncates larger outputs safely", () =>
    Effect.sync(() => {
      const encoder = new TextEncoder()
      const decoder = new TextDecoder("utf-8", { fatal: true })
      const exact = "x".repeat(AntigravityMcpBridge.MAX_EXECUTE_BYTES)
      expect(AntigravityMcpBridge.capExecuteText(exact)).toBe(exact)
      expect(AntigravityMcpBridge.capExecuteText("short")).toBe("short")

      const big = `HEAD_MARKER_${"a".repeat(12_000)}_TAIL_MARKER`
      const originalBytes = encoder.encode(big).byteLength
      const capped = AntigravityMcpBridge.capExecuteText(big)
      expect(encoder.encode(capped).byteLength).toBeLessThanOrEqual(AntigravityMcpBridge.MAX_EXECUTE_BYTES)
      expect(capped).toContain("HEAD_MARKER_")
      expect(capped).toContain("_TAIL_MARKER")
      expect(capped).toContain(`${originalBytes} bytes`)

      for (const pad of [0, 1, 2, 3]) {
        const prefix = "z".repeat(pad)
        const multibyte = `${prefix}${"🚀".repeat(1_500)}${"中".repeat(1_500)}${prefix}`
        const result = AntigravityMcpBridge.capExecuteText(multibyte)
        const encoded = encoder.encode(result)
        expect(encoded.byteLength).toBeLessThanOrEqual(AntigravityMcpBridge.MAX_EXECUTE_BYTES)
        expect(decoder.decode(encoded)).toBe(result)
        expect(result).toContain(`${encoder.encode(multibyte).byteLength} bytes`)
      }
    }),
  )

  it.effect("caps oversized execute tool responses over MCP while leaving non-execute tools untouched", () =>
    Effect.promise(async () => {
      const encoder = new TextEncoder()
      const hugeExecute = `EXEC_HEAD_${"e".repeat(15_000)}_EXEC_TAIL`
      const hugeOther = `OTHER_HEAD_${"o".repeat(15_000)}_OTHER_TAIL`
      const bridge = await AntigravityMcpBridge.start({
        call: async (_sessionID, name) => {
          if (name === "execute") {
            return {
              content: [
                { type: "text", text: hugeExecute.slice(0, 7_500) },
                { type: "text", text: hugeExecute.slice(7_500) },
                { type: "image", mimeType: "image/png", data: "QUJD" },
              ],
            }
          }
          return { content: [{ type: "text", text: hugeOther }] }
        },
      })
      try {
        const tools: AntigravityACP.OpenCodeTool[] = [
          { name: "execute", description: "Code Mode", inputSchema: { type: "object", properties: {} } },
          { name: "other", description: "Other tool", inputSchema: { type: "object", properties: {} } },
        ]
        const reg = bridge.register({ sessionID: "ses_cap", tools })
        const rpc = async (body: unknown) =>
          (
            await fetch(reg.url, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            })
          ).json() as Promise<{
            result: { content: Array<{ type: string; text?: string; mimeType?: string; data?: string }> }
          }>

        const execJson = await rpc({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "execute", arguments: {} },
        })
        expect(execJson.result.content).toHaveLength(2)
        const execText = execJson.result.content[0]?.text ?? ""
        expect(encoder.encode(execText).byteLength).toBeLessThanOrEqual(AntigravityMcpBridge.MAX_EXECUTE_BYTES)
        expect(execText).toContain("EXEC_HEAD_")
        expect(execText).toContain("_EXEC_TAIL")
        expect(execJson.result.content[1]).toEqual({ type: "image", mimeType: "image/png", data: "QUJD" })

        const otherJson = await rpc({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "other", arguments: {} },
        })
        expect(otherJson.result.content[0]?.text).toBe(hugeOther)
      } finally {
        await bridge.close()
      }
    }),
  )

  it.effect(
    "attaches OpenCode tools on primary turns, reopens if toolset changes, and allows mcp_opencode_* ACP permission",
    () =>
      Effect.promise(async () => {
        const opened: Array<AntigravityACP.NewSessionOptions | undefined> = []
        const openedIDs: string[] = []
        const asserted: AntigravitySession.PermissionCheck[] = []
        let askPermission!: (req: RequestPermissionRequest) => Promise<unknown>
        const session = AntigravitySession.make({
          directory: "/repo",
          assert: async (check) => {
            asserted.push(check)
            return true
          },
          tools: {
            call: async () => ({ content: [{ type: "text", text: "ok" }] }),
          },
          connect: async (acp) => {
            askPermission = async (req) => acp.permission!(req)
            const base = fakeCLI(1, acp.permission)
            return {
              ...base.connection,
              newSession: async (cwd, opts) => {
                opened.push(opts)
                const created = await base.connection.newSession(cwd)
                openedIDs.push(created.sessionId)
                return created
              },
            }
          },
        })
        const toolA: AntigravityACP.OpenCodeTool = {
          name: "execute",
          description: "Code Mode",
          inputSchema: { type: "object", properties: {} },
        }
        const toolB: AntigravityACP.OpenCodeTool = {
          name: "subagent",
          description: "Subagent",
          inputSchema: { type: "object", properties: {} },
        }
        await session.run(
          {
            ...turn("ses_primary"),
            agent: "build",
            kind: "primary",
            tools: [toolA],
            systemPromptAppend: "OpenCode instructions",
            history: () => ["g1"],
          },
          () => {},
          signal,
        )
        await session.run({ ...turn("ses_primary"), agent: "build", kind: "title" }, () => {}, signal)
        // Adding a new tool mid-session reopens the ACP conversation so `tools/list` refreshes.
        await session.run(
          {
            ...turn("ses_primary"),
            agent: "build",
            kind: "primary",
            tools: [toolA, toolB],
            systemPromptAppend: "OpenCode instructions",
            history: () => ["g1", "g2"],
            seed: () => [{ kind: "text", text: "seeded" }],
          },
          () => {},
          signal,
        )

        expect(opened.length).toBe(3)
        expect(opened[0]?.sessionID).toBe("ses_primary")
        expect(opened[0]?.tools.map((t) => t.name)).toEqual(["execute"])
        expect(opened[0]?.systemPromptAppend).toBe("OpenCode instructions")
        expect(opened[1]).toBeUndefined()
        expect(opened[2]?.tools.map((t) => t.name)).toEqual(["execute", "subagent"])

        // Primary conversation allows any mcp_opencode_* tool without double-prompting `assert`.
        const decision = (await askPermission({
          sessionId: openedIDs[2]!,
          toolCall: { toolCallId: "tc-1", kind: "other", title: `Run ${AntigravityACP.MCP_TOOL_PREFIX}execute` },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        })) as { outcome: { outcome: string; optionId?: string } }
        expect(decision.outcome).toEqual({ outcome: "selected", optionId: "allow" })
        expect(asserted).toEqual([])
      }),
  )

  it.effect("makeToolBridge routes calls through HostedTools and converts text and image outputs", () =>
    Effect.promise(async () => {
      const bridge = makeToolBridge()
      const sid = Session.ID.make("ses_hosted_test")
      const seen: Array<{ name: string; input: unknown }> = []
      const unregister = HostedTools.register(sid, async (call) => {
        seen.push({ name: call.name, input: call.input })
        return {
          content: [
            { type: "text", text: "ok" },
            { type: "file", uri: "data:image/png;base64,QUJD", mime: "image/png", name: "shot.png" },
            { type: "file", uri: "file:///tmp/out.bin", mime: "application/octet-stream", name: "out.bin" },
          ],
        }
      })
      try {
        const res = await bridge.call(sid, "execute", { code: "return 1" })
        expect(res.isError).toBeUndefined()
        expect(res.content).toEqual([
          { type: "text", text: "ok" },
          { type: "image", mimeType: "image/png", data: "QUJD" },
          { type: "text", text: "[file: out.bin (application/octet-stream)]" },
        ])
        expect(seen).toEqual([{ name: "execute", input: { code: "return 1" } }])
      } finally {
        unregister()
      }
      const afterUnregister = await bridge.call(sid, "execute", { code: "return 1" })
      expect(afterUnregister.isError).toBe(true)
    }),
  )

  it.effect(
    "delivers all pending <background-result> and queued user messages on a continued primary turn without re-sending earlier ones",
    () =>
      Effect.promise(async () => {
        const { session, clis } = sessions()
        const model = new AntigravityLanguageModel.Model("gemini-3.8-flash", {
          run: (request, onUpdate, abort) => session.run(request, onUpdate, abort),
        })
        const send = async (prompt: LanguageModelV3Prompt) => {
          const result = await model.doStream({
            headers: {
              [AntigravityLanguageModel.SESSION_HEADER]: "ses_multi_bg",
              [AntigravityLanguageModel.KIND_HEADER]: "primary",
            },
            prompt,
          })
          const reader = result.stream.getReader()
          while (!(await reader.read()).done) {}
        }
        const sys = { role: "system" as const, content: "OpenCode instructions" }
        const u1 = { role: "user" as const, content: [{ type: "text" as const, text: "Launch two explore agents" }] }
        const a1 = { role: "assistant" as const, content: [{ type: "text" as const, text: "Launched A and B." }] }
        const bgA = {
          role: "user" as const,
          content: [
            {
              type: "text" as const,
              text: '<background-result kind="subagent" sessionID="ses_child_a" state="completed" description="Audit A">\nResult A\n</background-result>',
            },
          ],
        }
        const bgB = {
          role: "user" as const,
          content: [
            {
              type: "text" as const,
              text: '<background-result kind="subagent" sessionID="ses_child_b" state="completed" description="Audit B">\nResult B\n</background-result>',
            },
          ],
        }
        const a2 = { role: "assistant" as const, content: [{ type: "text" as const, text: "Got both A and B." }] }
        const queuedUser = {
          role: "user" as const,
          content: [{ type: "text" as const, text: "Also check the release log." }],
        }
        const bgC = {
          role: "user" as const,
          content: [
            {
              type: "text" as const,
              text: '<background-result kind="shell" id="sh_1" state="completed">\nRelease green\n</background-result>',
            },
          ],
        }

        // Turn 1: initial request.
        await send([sys, u1])
        // Turn 2: two subagents completed while Turn 1 was running; both must reach the CLI in arrival order.
        await send([sys, u1, a1, bgA, bgB])
        // Turn 3: a user follow-up and a background shell result arrive back-to-back; neither is dropped, and A/B are not re-sent.
        await send([sys, u1, a1, bgA, bgB, a2, queuedUser, bgC])

        expect(clis[0]!.calls).toEqual(["new cli1-s1", "prompt cli1-s1", "prompt cli1-s1", "prompt cli1-s1"])
        expect(clis[0]!.sent).toEqual([
          "Launch two explore agents",
          `${bgA.content[0].text}\n\n${bgB.content[0].text}`,
          `${queuedUser.content[0].text}\n\n${bgC.content[0].text}`,
        ])
      }),
  )

  it.effect("skips an already-seen user message after an empty reply while sending all new user messages", () =>
    Effect.promise(async () => {
      const { session, clis } = sessions()
      const model = new AntigravityLanguageModel.Model("gemini-3.8-flash", {
        run: (request, onUpdate, abort) => session.run(request, onUpdate, abort),
      })
      const send = async (prompt: LanguageModelV3Prompt) => {
        const result = await model.doStream({
          headers: {
            [AntigravityLanguageModel.SESSION_HEADER]: "ses_empty_reply",
            [AntigravityLanguageModel.KIND_HEADER]: "primary",
          },
          prompt,
        })
        const reader = result.stream.getReader()
        while (!(await reader.read()).done) {}
      }
      const u1 = { role: "user" as const, content: [{ type: "text" as const, text: "first" }] }
      const a1 = { role: "assistant" as const, content: [{ type: "text" as const, text: "ok" }] }
      const emptyTurn = { role: "user" as const, content: [{ type: "text" as const, text: "no visible reply" }] }
      const u3 = { role: "user" as const, content: [{ type: "text" as const, text: "follow up one" }] }
      const u4 = { role: "user" as const, content: [{ type: "text" as const, text: "follow up two" }] }

      await send([u1])
      await send([u1, a1, emptyTurn])
      await send([u1, a1, emptyTurn, u3, u4])

      expect(clis[0]!.sent).toEqual(["first", "no visible reply", "follow up one\n\nfollow up two"])
    }),
  )

  it.effect("reseeds a fresh CLI conversation when an intermediate turn ran outside Antigravity", () =>
    Effect.promise(async () => {
      const { session, clis } = sessions()
      const model = new AntigravityLanguageModel.Model("gemini-3.8-flash", {
        run: (request, onUpdate, abort) => session.run(request, onUpdate, abort),
      })
      const send = async (prompt: LanguageModelV3Prompt) => {
        const result = await model.doStream({
          headers: {
            [AntigravityLanguageModel.SESSION_HEADER]: "ses_hop",
            [AntigravityLanguageModel.KIND_HEADER]: "primary",
          },
          prompt,
        })
        const reader = result.stream.getReader()
        while (!(await reader.read()).done) {}
      }
      const u1 = { role: "user" as const, content: [{ type: "text" as const, text: "turn one on agy" }] }
      const a1 = { role: "assistant" as const, content: [{ type: "text" as const, text: "reply one" }] }
      const u2 = { role: "user" as const, content: [{ type: "text" as const, text: "turn two on other provider" }] }
      const a2 = { role: "assistant" as const, content: [{ type: "text" as const, text: "reply two from other" }] }
      const u3 = { role: "user" as const, content: [{ type: "text" as const, text: "turn three back on agy" }] }

      await send([u1])
      await send([u1, a1, u2, a2, u3])

      expect(clis[0]!.calls).toEqual([
        "new cli1-s1",
        "prompt cli1-s1",
        "close cli1-s1",
        "new cli1-s2",
        "prompt cli1-s2",
      ])
      expect(clis[0]!.sent[1]).toContain("[User]: turn two on other provider")
      expect(clis[0]!.sent[1]).toContain("[Assistant]: reply two from other")
      expect(clis[0]!.sent[1]?.endsWith("turn three back on agy")).toBe(true)
    }),
  )

  it.effect(
    "caps oversized multi-message continuations within MAX_REQUEST_BYTES while keeping user text and XML tags",
    () =>
      Effect.sync(() => {
        const encoder = new TextEncoder()
        const u1 = { role: "user" as const, content: [{ type: "text" as const, text: "start" }] }
        const a1 = { role: "assistant" as const, content: [{ type: "text" as const, text: "running" }] }
        const userNote = {
          role: "user" as const,
          content: [{ type: "text" as const, text: "USER_FOLLOWUP_KEEP_WHOLE" }],
        }
        const hugeA = {
          role: "user" as const,
          content: [
            {
              type: "text" as const,
              text: `<background-result kind="subagent" sessionID="ses_a" state="completed">\nHEAD_A_${"a".repeat(120_000)}_TAIL_A\n</background-result>`,
            },
          ],
        }
        const hugeB = {
          role: "user" as const,
          content: [
            {
              type: "text" as const,
              text: `<background-result kind="subagent" sessionID="ses_b" state="completed">\nHEAD_B_${"b".repeat(120_000)}_TAIL_B\n</background-result>`,
            },
          ],
        }
        const seen = Fingerprint.groups([u1]).map((group) => group.hash)
        const parts = AntigravityLanguageModel.readContinuation([u1, a1, userNote, hugeA, hugeB], seen)
        expect(parts).toHaveLength(1)
        const only = parts[0]!
        if (only.kind !== "text") throw new Error("expected text")
        expect(encoder.encode(only.text).byteLength).toBeLessThanOrEqual(AntigravityLanguageModel.MAX_REQUEST_BYTES)
        expect(only.text).toContain("USER_FOLLOWUP_KEEP_WHOLE")
        expect(only.text).toContain('<background-result kind="subagent" sessionID="ses_a" state="completed">')
        expect(only.text).toContain("HEAD_A_")
        expect(only.text).toContain("_TAIL_A\n</background-result>")
        expect(only.text).toContain('<background-result kind="subagent" sessionID="ses_b" state="completed">')
        expect(only.text).toContain("HEAD_B_")
        expect(only.text).toContain("_TAIL_B\n</background-result>")
      }),
  )

  it.effect(
    "preserves pending user and background-result messages when a turn fails in setModel or prompt and retries",
    () =>
      Effect.promise(async () => {
        let failSetModel = false
        let failPrompt = false
        const clis: FakeCLI[] = []
        const session = AntigravitySession.make({
          directory: "/repo",
          connect: async (acp) => {
            const base = fakeCLI(clis.length + 1, acp.permission)
            const wrapped: FakeCLI = {
              ...base,
              connection: {
                ...base.connection,
                setModel: async (sessionId, modelId) => {
                  if (failSetModel) {
                    failSetModel = false
                    throw new Error("transient setModel error")
                  }
                  return base.connection.setModel(sessionId, modelId)
                },
                prompt: async (sessionId, prompt, onUpdate, abort) => {
                  if (failPrompt) {
                    failPrompt = false
                    throw new Error("transient prompt rejection")
                  }
                  return base.connection.prompt(sessionId, prompt, onUpdate, abort)
                },
              },
            }
            clis.push(wrapped)
            return wrapped.connection
          },
        })
        const makeModel = (effort?: string) =>
          new AntigravityLanguageModel.Model("gemini-3.8-flash", {
            run: (request, onUpdate, abort) =>
              session.run({ ...request, ...(effort ? { effort } : {}) }, onUpdate, abort),
          })
        const drain = async (model: AntigravityLanguageModel.Model, prompt: LanguageModelV3Prompt) => {
          const result = await model.doStream({
            headers: {
              [AntigravityLanguageModel.SESSION_HEADER]: "ses_retry",
              [AntigravityLanguageModel.KIND_HEADER]: "primary",
            },
            prompt,
          })
          const reader = result.stream.getReader()
          while (!(await reader.read()).done) {}
        }

        const u1 = { role: "user" as const, content: [{ type: "text" as const, text: "initial task" }] }
        const a1 = { role: "assistant" as const, content: [{ type: "text" as const, text: "started" }] }
        const bgA = {
          role: "user" as const,
          content: [
            {
              type: "text" as const,
              text: '<background-result kind="subagent" sessionID="ses_1">\nA\n</background-result>',
            },
          ],
        }
        const bgB = {
          role: "user" as const,
          content: [
            {
              type: "text" as const,
              text: '<background-result kind="subagent" sessionID="ses_2">\nB\n</background-result>',
            },
          ],
        }

        await drain(makeModel(), [u1])

        // 1. Failure in setModel before connection.prompt: chat.seen has not advanced, so retry delivers both A and B.
        failSetModel = true
        await expect(drain(makeModel("low"), [u1, a1, bgA, bgB])).rejects.toThrow("transient setModel error")
        await drain(makeModel("low"), [u1, a1, bgA, bgB])
        expect(clis[0]!.sent).toEqual(["initial task", `${bgA.content[0].text}\n\n${bgB.content[0].text}`])

        // 2. Failure in connection.prompt: drops ambiguous conversation and reseeds on retry so u3 is never lost.
        const a2 = { role: "assistant" as const, content: [{ type: "text" as const, text: "handled A and B" }] }
        const u3 = { role: "user" as const, content: [{ type: "text" as const, text: "important follow-up" }] }
        failPrompt = true
        await expect(drain(makeModel("low"), [u1, a1, bgA, bgB, a2, u3])).rejects.toThrow("transient prompt rejection")
        await drain(makeModel("low"), [u1, a1, bgA, bgB, a2, u3])
        expect(clis[0]!.calls).toContain("close cli1-s1")
        expect(clis[0]!.calls).toContain("new cli1-s2")
        expect(clis[0]!.sent.at(-1)).not.toBe("[continue]")
        expect(clis[0]!.sent.at(-1)?.endsWith("important follow-up")).toBe(true)
        expect(clis[0]!.sent.at(-1)).toContain("handled A and B")
      }),
  )
})

const appendTools: AntigravityACP.OpenCodeTool[] = [
  { name: "execute", description: "Run Code Mode", inputSchema: { type: "object", properties: {} } },
]

function utf8(text: string) {
  return new TextEncoder().encode(text).byteLength
}

async function appendFor(instructions: unknown) {
  let seen: AntigravitySession.Request | undefined
  const model = new AntigravityLanguageModel.Model("gemini-3.8-flash", {
    run: async (request) => {
      seen = request
      return { stopReason: "end_turn", usage: undefined, context: undefined }
    },
  })
  const result = await model.doStream({
    headers: {
      [AntigravityLanguageModel.SESSION_HEADER]: "ses_a",
      [AntigravityLanguageModel.KIND_HEADER]: "primary",
    },
    providerOptions: { [Provider.ID.antigravity]: { [AntigravityLanguageModel.INSTRUCTIONS_OPTION]: instructions } },
    prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  } as Parameters<AntigravityLanguageModel.Model["doStream"]>[0])
  const reader = result.stream.getReader()
  while (!(await reader.read()).done) {}
  return seen?.systemPromptAppend
}
