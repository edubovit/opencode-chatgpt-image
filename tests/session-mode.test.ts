import assert from "node:assert/strict"
import { test } from "node:test"
import type { CommandDefinition, CommandInvocation } from "@opencode/plugin/promise/command"
import type { SessionContext } from "@opencode/plugin/promise/session"
import type { Info, ToolContext } from "@opencode/plugin/promise/tool"
import { createImageSessions, withSessionModes } from "../src/session-mode.ts"
import { imageModes, type ImageMode } from "../src/config.ts"

type Context = Parameters<typeof withSessionModes>[0]
type Route = Exclude<ImageMode, "off">
const names = { chatgpt: "chatgpt_image", api: "openai_image" } as const
const session = (id: string) => id as ToolContext["sessionID"]

async function fixture(defaultMode: ImageMode = "chatgpt", hasKey = true) {
  const hooks = new Map<string, (event: SessionContext) => void>()
  const notices: Record<string, unknown>[] = []
  const commands: CommandDefinition[] = []
  const calls: Route[] = []
  let executor: Info["execute"] = async () => ({ content: "generated" })
  const sessions = createImageSessions(defaultMode)
  const tool = (route: Route): Info<Record<string, unknown>> => ({
    name: names[route], description: `${route} schema`, options: { codemode: false },
    input: { type: "object", properties: { output_path: { type: "string" } }, required: ["output_path"] },
    execute: (input, call) => { calls.push(route); return executor(input, call) },
  })
  const ctx = {
    session: { async hook(name: string, callback: (event: SessionContext) => void) {
      hooks.set(name, callback)
      return { async dispose() { hooks.delete(name) } }
    } },
    command: { async transform(callback: (editor: { add(command: CommandDefinition): void }) => void) {
      callback({ add: command => commands.push(command) })
      return { async dispose() {} }
    } },
    rpc: { async register() { return {
      events: { async emit(name: string, data: Record<string, unknown>) { assert.equal(name, "status"); notices.push(data) } },
      async dispose() {},
    } } },
  } as unknown as Context
  const tools = await withSessionModes(ctx, { chatgpt: tool("chatgpt"), api: hasKey ? tool("api") : undefined }, sessions)
  const command = (id: string, text: string, extras: Partial<CommandInvocation["prompt"]> = {}) => commands[0]!.execute({
    sessionID: session(id), prompt: { text, ...extras }, delivery: "queue",
  })
  const visible = (id: string, hook = "context") => {
    const event: SessionContext = {
      sessionID: session(id), agent: "build" as SessionContext["agent"],
      model: { providerID: "fake", id: "fake" } as SessionContext["model"],
      system: [], messages: [], options: {},
      tools: Object.fromEntries([...tools.map(t => t.name), "read"].map(name => [name, { description: name, input: { type: "object" } }])),
    }
    hooks.get(hook)!(event)
    assert.ok(event.tools.read)
    assert.deepEqual(event.system, [])
    assert.deepEqual(event.messages, [])
    assert.deepEqual(event.options, {})
    return Object.keys(event.tools).filter(name => name !== "read")
  }
  const execute = (id: string, route: Route, codemode?: boolean) => tools.find(tool => tool.name === names[route])!.execute({ output_path: "out.png" }, {
    sessionID: session(id), agent: "build" as ToolContext["agent"], messageID: "msg_fake" as ToolContext["messageID"],
    id: "call_fake" as ToolContext["id"], codemode, signal: new AbortController().signal, async progress() {},
    tool: { call() { throw new Error("Unexpected nested tool call") } },
  })
  return { hooks, notices, commands, sessions, tools, command, visible, execute, calls,
    executor(next: Info["execute"]) { executor = next } }
}

const expected = (mode: ImageMode) => mode === "off" ? [] : [names[mode]]

test("chronological tool declarations cannot re-advertise a hidden or denied image tool", async () => {
  const f = await fixture("off")
  const original: Extract<SessionContext["messages"][number], { role: "system" }> = {
    id: "instructions", role: "system", content: [{ type: "text", text: "Keep this instruction" }], metadata: { keep: true },
    tools: { add: ["read", ...Object.values(names)].map(name => ({ type: "tool", name, description: name, inputSchema: {} })), remove: ["unrelated"] },
  }
  for (const mode of imageModes) {
    await f.command("ses_a", mode)
    for (const permitted of [true, false]) {
      for (const filter of f.hooks.values()) {
        const event: SessionContext = {
          sessionID: session("ses_a"), agent: "build" as SessionContext["agent"],
          model: { providerID: "fake", id: "fake" } as SessionContext["model"], system: [], options: {},
          messages: [original], tools: Object.fromEntries((permitted ? Object.values(names) : []).map(name => [name, { description: name, input: { type: "object" } }])),
        }
        filter(event)
        const message = event.messages[0]!
        assert.ok(message.role === "system")
        assert.deepEqual(message.tools?.add.map(tool => tool.name), ["read"])
        assert.deepEqual(Object.keys(event.tools), permitted ? expected(mode) : [])
        assert.equal(message.content, original.content)
        assert.equal(message.metadata, original.metadata)
        assert.deepEqual(message.tools?.remove, ["unrelated"])
      }
    }
  }
  assert.equal(original.tools!.add.length, 3)
})

for (const defaultMode of imageModes) {
  test(`session switch matrix, default ${defaultMode}`, async () => {
    const f = await fixture(defaultMode)
    assert.equal(f.commands.length, 1)
    assert.equal(f.commands[0]!.name, "images")
    assert.deepEqual([...f.hooks.keys()], ["context", "compaction", "generate"])
    for (const hook of f.hooks.keys()) assert.deepEqual(f.visible("ses_a", hook), expected(defaultMode))
    for (const tool of f.tools) assert.equal(tool.options?.codemode, false)
    assert.deepEqual(f.notices, [])
    for (const mode of ["api", "chatgpt", "api", "off", defaultMode] as const) {
      await f.command("ses_a", mode)
      assert.deepEqual(f.notices.at(-1), { sessionID: "ses_a", mode, defaultMode })
      for (const hook of f.hooks.keys()) {
        assert.deepEqual(f.visible("ses_a", hook), expected(mode))
        assert.deepEqual(f.visible("ses_b", hook), expected(defaultMode))
        assert.deepEqual(f.visible("ses_child", hook), expected(defaultMode))
      }
    }
    assert.deepEqual(f.calls, [])
  })
}

test("status and empty commands report the current and default mode without running either tool", async () => {
  const f = await fixture("off")
  for (const text of ["", "status", " STATUS "]) {
    await f.command("ses_a", text)
    assert.deepEqual(f.visible("ses_a"), [])
    assert.deepEqual(f.notices.at(-1), { sessionID: "ses_a", mode: "off", defaultMode: "off" })
  }
  await f.command("ses_a", " API ")
  await f.command("ses_a", "status")
  assert.equal(f.notices.at(-1)?.mode, "api")
  assert.deepEqual(f.calls, [])
})

test("invalid arguments and attachments do not change state or emit notices", async () => {
  const f = await fixture("chatgpt")
  for (const text of ["on", "toggle", "api now", "api\noff", "generate a picture"]) {
    await assert.rejects(f.command("ses_a", text), /Use \/images/)
  }
  await assert.rejects(f.command("ses_a", "api", { files: [{ uri: "file:///unused.png" }] }), /without attachments/)
  assert.deepEqual(f.visible("ses_a"), ["chatgpt_image"])
  assert.deepEqual(f.notices, [])
})

test("API without a configured key is rejected without mutating the mode or emitting a success event", async () => {
  const f = await fixture("chatgpt", false)
  for (const mode of ["off", "chatgpt"] as const) {
    await f.command("ses_a", mode)
    const before = f.notices.length
    await assert.rejects(f.command("ses_a", "api"), /apiKey/)
    assert.deepEqual(f.visible("ses_a"), expected(mode))
    assert.equal(f.notices.length, before)
  }
  assert.deepEqual(f.calls, [])
})

test("captured executors check their own route at entry and never substitute another backend", async () => {
  const f = await fixture("off")
  for (const mode of ["chatgpt", "api", "off"] as const) {
    await f.command("ses_a", mode)
    for (const route of ["api", "chatgpt"] as const) {
      if (route === mode) await f.execute("ses_a", route)
      else await assert.rejects(f.execute("ses_a", route), /unavailable/)
      await assert.rejects(f.execute("ses_b", route), /unavailable/)
    }
  }
  assert.deepEqual(f.calls, ["chatgpt", "api"])
})

test("Code Mode cannot run a selected image tool by name even when it is offered directly", async () => {
  const f = await fixture("off")
  for (const route of ["api", "chatgpt"] as const) {
    await f.command("ses_a", route)
    assert.deepEqual(f.visible("ses_a"), [names[route]])
    await assert.rejects(f.execute("ses_a", route, true), /must be called directly.*No image request was submitted/)
  }
  assert.deepEqual(f.calls, [])
})

test("changing the billing mode does not cancel or reroute an executor that already started", async () => {
  const f = await fixture("api")
  let finish!: (result: { content: string }) => void
  f.executor(() => new Promise(resolve => { finish = resolve }))
  const running = f.execute("ses_a", "api")
  await f.command("ses_a", "chatgpt")
  finish({ content: "already completed" })
  assert.deepEqual(await running, { content: "already completed" })
  await assert.rejects(f.execute("ses_a", "api"), /unavailable/)
  assert.deepEqual(f.calls, ["api"])
})

for (const defaultMode of imageModes) {
  test(`unload revokes both old executors and reload uses default ${defaultMode}`, async () => {
    const previous = await fixture(defaultMode)
    await previous.command("ses_a", defaultMode === "api" ? "chatgpt" : "api")
    previous.sessions.dispose()
    assert.deepEqual(previous.visible("ses_a"), [])
    for (const route of ["chatgpt", "api"] as const) await assert.rejects(previous.execute("ses_a", route), /cancelled/)
    await assert.rejects(previous.command("ses_a", "chatgpt"), /cancelled/)
    const next = await fixture(defaultMode)
    assert.deepEqual(next.visible("ses_a"), expected(defaultMode))
  })
}
