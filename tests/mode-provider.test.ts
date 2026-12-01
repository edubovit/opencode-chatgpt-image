import assert from "node:assert/strict"
import { test } from "node:test"
import { ai, LanguageModel, Message } from "@opencode/ai/effect"
import { configure } from "@opencode/ai/providers/openai"
import type { OpenAIChatBody } from "@opencode/ai/protocols/openai-chat"
import type { OpenAIResponsesBody } from "@opencode/ai/protocols/openai-responses"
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
    session: { async hook(name, callback) {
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
      add: ["lookup", chatgpt, api].map(name => ({ name, description: `Earlier ${name}`, inputSchema: schema })),
    } }),
    Message.assistant({ type: "tool-call", id: "old_call", name: chatgpt, input: {} }),
    Message.tool({ id: "old_call", name: chatgpt, result: "Already saved", resultType: "text" }),
    Message.user("What happened?"),
  ]
  const provider = configure({ apiKey: false, baseURL: "https://unused.invalid/v1" })
  const responses = LanguageModel.update(provider.responses("fixture"), { capabilities: { tools: { updates: ["add", "replace"] } } })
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
      const compile = (model: LanguageModel) => Effect.runPromise(compileRequest(ai.request({ model, messages: event.messages, system: event.system, tools })))

      const chat: OpenAIChatBody = (await compile(provider.chat("fixture"))).body
      assert.deepEqual(chat.tools?.map(t => t.type === "function" && [t.function.name, t.function.description]), [
        ["read", "read"], ...active.map(name => [name, `Earlier ${name}`]), ["lookup", "Earlier lookup"],
      ])
      assert.ok(chat.messages.some(message => typeof message.content === "string" && message.content.includes(note)))
      assert.partialDeepStrictEqual(chat.messages, [
        { role: "assistant", tool_calls: [{ id: "old_call", function: { name: chatgpt } }] },
        { role: "tool", tool_call_id: "old_call", content: "Already saved" },
      ])

      const body: OpenAIResponsesBody = (await compile(responses)).body
      assert.deepEqual(body.tools ?? [], [])
      const declarations = body.input.flatMap(item => {
        if (item.type !== "additional_tools") return []
        assert.ok(Array.isArray(item.tools))
        return [item.tools.map(tool => tool.name)]
      })
      assert.deepEqual(declarations, [["read", ...active], ["lookup", ...active]])
      assert.partialDeepStrictEqual(body.input, [
        { type: "message", role: "developer", content: note },
        { type: "function_call", call_id: "old_call", name: chatgpt },
        { type: "function_call_output", call_id: "old_call", output: "Already saved" },
      ])
    })
  }
})
