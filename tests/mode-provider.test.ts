import assert from "node:assert/strict"
import { test } from "node:test"
import { ai, LanguageModel, Message } from "@opencode/ai/effect"
import { openai } from "@opencode/ai/providers/openai"
import { compileRequest } from "@opencode/ai/testing"
import type { CommandDefinition } from "@opencode/plugin/promise/command"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { Effect } from "effect"
import { withSessionModes } from "../src/session-mode.ts"

test("session mode filters both folded Chat tools and chronological Responses declarations", async t => {
  t.mock.method(globalThis, "fetch", () => assert.fail("Compiling a request must not dispatch it"))
  const chatgpt = "chatgpt_image"
  const api = "openai_image"
  const schema = { type: "object", properties: {} } as const
  const tool = (name: string) => ({ name, description: name, input: schema, execute: async () => assert.fail("Unexpected tool call") })
  const registration = { async dispose() {} }
  let filter!: (event: SessionContext) => void | Promise<void>
  let images!: CommandDefinition
  const registered = await withSessionModes({
    session: { async context() { return assert.fail("History without media should not load attachments") }, async hook(name, callback) {
      if (name === "context") filter = callback as typeof filter
      return registration
    } },
    command: { async transform(edit) { edit({ add(command) { images = command } }); return registration } },
    rpc: { async register() { return { ...registration, events: { async emit() {} } } } },
  }, { chatgpt: tool(chatgpt), api: tool(api) }, "off", new AbortController().signal)

  const note = "Keep this instruction from the earlier turn."
  const history = [
    Message.user("Make an image"),
    Message.make({ role: "system", content: note, tools: {
      remove: [api, chatgpt],
      add: [
        ...["lookup", chatgpt, api, "generate_image"].map(name => ({ name, description: `Earlier ${name}`, inputSchema: schema })),
        { type: "namespace", name: "openai", tools: [
          { name: "image", description: "Nested image", inputSchema: schema },
          { name: "lookup", description: "Nested lookup", inputSchema: schema },
        ] },
        { type: "namespace", name: "experimental", tools: [
          { type: "namespace", name: "image", tools: [{ name: "generate", description: "Nested native", inputSchema: schema }] },
        ] },
      ],
    } }),
    Message.assistant({ type: "tool-call", id: "old_call", name: chatgpt, input: {} }),
    Message.tool({ id: "old_call", name: chatgpt, result: "Already saved", resultType: "text" }),
    Message.user("What happened?"),
  ]
  const provider = openai({ apiKey: false, baseURL: "https://unused.invalid/v1" })
  const chatModel = provider.model("fixture", { api: "chat-completions" })
  const responses = LanguageModel.update(provider.model("fixture", { api: "responses" }), {
    capabilities: { tools: { updates: ["add", "replace"] } },
  })
  const sessionID = "ses_fixture" as SessionContext["sessionID"]

  for (const [mode, missing, active] of [
    ["off", undefined, []],
    ["chatgpt", undefined, [chatgpt]],
    ["api", undefined, [api]],
    ["api", api, []],
    ["chatgpt", chatgpt, []],
  ] as const) {
    await t.test(`${mode}${missing ? ` with ${missing} absent from the host tool map` : ""}`, async () => {
      await images.execute({ sessionID, prompt: { text: mode }, delivery: "queue" })
      const event: SessionContext = {
        sessionID, agent: "build" as SessionContext["agent"], model: { providerID: "openai", id: "fixture" } as SessionContext["model"],
        messages: [...history], system: [], options: {},
        tools: Object.fromEntries(["read", ...registered.map(tool => tool.name)].filter(name => name !== missing)
          .map(name => [name, { description: name, input: schema }])),
      }
      await filter(event)
      const tools = Object.entries(event.tools).map(([name, t]) => ({ name, description: t.description, inputSchema: t.input }))
      const compile = async (model: LanguageModel): Promise<Record<string, unknown>> => {
        const request = ai.request({ model, messages: event.messages, system: event.system, tools })
        return (await Effect.runPromise(compileRequest(request))).body
      }

      const chat = await compile(chatModel)
      assert.ok(Array.isArray(chat.tools))
      assert.deepEqual(chat.tools.map(t => t.type === "function" && [t.function.name, t.function.description]), [
        ["read", "read"], ...active.map(name => [name, name]), ["lookup", "Earlier lookup"], ["openai_lookup", "Nested lookup"],
      ])
      assert.ok(Array.isArray(chat.messages))
      assert.ok(chat.messages.some(message => typeof message.content === "string" && message.content.includes(note)))
      assert.partialDeepStrictEqual(chat.messages, [
        { role: "assistant", tool_calls: [{ id: "old_call", function: { name: chatgpt } }] },
        { role: "tool", tool_call_id: "old_call", content: "Already saved" },
      ])

      const body = await compile(responses)
      assert.deepEqual(body.tools ?? [], [])
      assert.ok(Array.isArray(body.input))
      const declarations = body.input.flatMap(item => {
        if (item.type !== "additional_tools") return []
        const additions: unknown = item.tools
        assert.ok(Array.isArray(additions))
        return [additions.map(tool => tool.name)]
      })
      assert.deepEqual(declarations, [["read", ...active], ["lookup", "openai"]])
      assert.doesNotMatch(JSON.stringify(body.input), /Nested image|Earlier (chatgpt_image|openai_image|generate_image)/)
      assert.partialDeepStrictEqual(body.input, [
        { type: "message", role: "developer", content: note },
        { type: "function_call", call_id: "old_call", name: chatgpt },
        { type: "function_call_output", call_id: "old_call", output: "Already saved" },
      ])
    })
  }
})
