import assert from "node:assert/strict"
import { test } from "node:test"
import { Media, Message } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/promise/plugin"
import type { CommandDefinition } from "@opencode/plugin/promise/command"
import type { SessionHooks, SessionContext } from "@opencode/plugin/promise/session"
import type { Info, ToolContext, ToolEditor, ToolHooks } from "@opencode/plugin/promise/tool"
import plugin from "../index.ts"

const key = "synthetic-api-key-never-live"
const native = "generate_image"
const legacy = "experimental_image_generate"
const initOrder = [`remove:${native}`, `remove:${legacy}`, "options"]

function fixture(options: Context["options"]) {
  const transforms = new Set<Parameters<Context["tool"]["transform"]>[0]>()
  const operations: string[] = []
  const catalog = new Map<string, Info>()
  const commands = new Map<string, CommandDefinition>()
  const hooks = new Set<keyof SessionHooks>()
  const handlers = new Map<string, ((event: SessionContext) => Promise<void> | void)[]>()
  let beforeExecute: ((event: ToolHooks["execute.before"]) => Promise<void> | void) | undefined
  let contextReads = 0
  let loadContext: Context["session"]["context"] = async () => []
  const unused = () => { throw new Error("Unexpected host capability access") }
  const original = [native, legacy, "unrelated_tool"].map(name => ({ name, description: name, input: { type: "object" }, execute: unused }))
  const editor: ToolEditor = {
    add(tool) { operations.push(`add:${tool.name}`); catalog.set(tool.name, tool) },
    remove(id) { operations.push(`remove:${id}`); catalog.delete(id) },
    list: unused, get: unused, namespace: unused, update: unused,
  }
  const reload = () => {
    catalog.clear()
    for (const tool of original) catalog.set(tool.name, tool)
    for (const transform of transforms) transform(editor)
  }
  reload()
  const used = {
    options,
    location: { directory: "/test" },
    event: {
      async *subscribe({ signal }: { signal: AbortSignal }) {
        await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
      },
    },
    command: {
      async transform(callback: Parameters<Context["command"]["transform"]>[0]) {
        callback({ add(command) { commands.set(command.name, command) } })
        return { async dispose() { commands.clear() } }
      },
    },
    session: {
      context: (async (input, options) => { contextReads++; return loadContext(input, options) }) satisfies Context["session"]["context"],
      hook: (async (name, handler) => {
        hooks.add(name)
        handlers.set(name, [...(handlers.get(name) ?? []), handler as (event: SessionContext) => Promise<void> | void])
        return { async dispose() { hooks.delete(name) } }
      }) satisfies Context["session"]["hook"],
    },
    rpc: {
      async register() {
        return { events: { async emit() {} }, async dispose() {} }
      },
    },
    tool: {
      async hook(name: string, handler: typeof beforeExecute) {
        assert.equal(name, "execute.before")
        beforeExecute = handler
        return { async dispose() { beforeExecute = undefined } }
      },
      async transform(callback: Parameters<Context["tool"]["transform"]>[0]) {
        transforms.add(callback)
        callback(editor)
        return { async dispose() { transforms.delete(callback); reload() } }
      },
    },
  }
  const ctx = new Proxy(used, {
    get(target, property) {
      if (property === "options") operations.push("options")
      if (Object.hasOwn(target, property)) return target[property as keyof typeof target]
      return unused()
    },
  }) as unknown as Context
  const request = async (sessionID: string, hook: string, messages: SessionContext["messages"] = [], available = [...catalog.keys()], input?: Record<string, unknown>) => {
    const event: SessionContext = {
      sessionID: sessionID as SessionContext["sessionID"], agent: "build" as SessionContext["agent"],
      model: { providerID: "fake", id: "fake" } as SessionContext["model"], system: [], messages, options: {},
      tools: Object.fromEntries(available.map(name => {
        const tool = catalog.get(name)!
        return [name, { description: tool.description, input: input ?? structuredClone(tool.input) as Record<string, unknown> }]
      })),
    }
    for (const handler of handlers.get(hook) ?? []) await handler(event)
    assert.deepEqual(event.system, [])
    return event
  }
  return {
    ctx, catalog, commands, hooks, operations, reload,
    request, loadContext(next: typeof loadContext) { loadContext = next }, get contextReads() { return contextReads },
    async before(tool: string, codemode: boolean) {
      assert.ok(beforeExecute)
      await beforeExecute({ tool, codemode, input: {} } as ToolHooks["execute.before"])
    },
    disposeScope() { transforms.clear(); commands.clear(); hooks.clear(); reload() },
    get tools() { return [...catalog.values()].filter(tool => !original.some(item => item.name === tool.name)) },
  }
}

test("an earlier request hook's restricted schema is not widened or populated with attachments", async () => {
  const f = fixture({ defaultMode: "api", apiKey: key })
  const cleanup = await plugin.setup(f.ctx)
  const restricted = { type: "object", properties: { n: { type: "integer", maximum: 1 } }, additionalProperties: false }
  const message = Message.make({ id: "msg_photo", role: "user", content: [{ type: "media", media: Media.base64("AAAA", "image/png") }] })
  const event = await f.request("ses_a", "context", [message], ["openai_image"], restricted)
  assert.equal(event.tools.openai_image!.input, restricted)
  assert.equal(f.contextReads, 0)
  await cleanup?.()
})

test("only the active route receives a session attachment manifest, without restoring a removed schema", async () => {
  const f = fixture({ defaultMode: "off", apiKey: key })
  const cleanup = await plugin.setup(f.ctx)
  f.loadContext(async ({ sessionID }) => {
    if (sessionID === "ses_error") throw new Error("secret-host-failure")
    return [{ id: `msg_${sessionID}`, type: "user", time: { created: 0 }, text: "private text", files: [{ mime: "image/png", data: "private bytes", source: { type: "inline" }, name: "private name" }] }]
  })
  const request = async (sessionID: string, hook: string, available = f.tools.map(tool => tool.name)) => {
    const messages = [Message.make({ id: `msg_${sessionID}`, role: "user", content: [
      { type: "media", media: Media.base64("private bytes", "image/png") },
    ] })]
    const event = await f.request(sessionID, hook, messages, available)
    assert.deepEqual(event.messages, messages)
    const visible = Object.keys(event.tools)
    assert.ok(visible.length <= 1, "Never expose both billing routes")
    if (!visible.length) return ""
    const definition = event.tools[visible[0]!]!
    assert.ok(definition.description.length <= 2048)
    assert.match(definition.description, /preserve.*identity/)
    assert.match(definition.description, /do not silently omit/i)
    assert.equal(definition.input.additionalProperties, false)
    const properties = definition.input.properties as { reference_images: { description: string } }
    return properties.reference_images.description
  }
  const select = (sessionID: string, text: string) => f.commands.get("images")!.execute({ sessionID: sessionID as ToolContext["sessionID"], prompt: { text }, delivery: "queue" })
  assert.equal(await request("ses_a", "context"), "")
  assert.equal(f.contextReads, 0)
  for (const [mode, toolName] of [["api", "openai_image"], ["chatgpt", "chatgpt_image"]] as const) {
    await select("ses_a", mode)
    for (const hook of ["context", "generate"]) {
      const description = await request("ses_a", hook)
      assert.ok(f.catalog.get(toolName)!.description.includes("reference_images"))
      assert.match(description, /attachment:msg_ses_a:1/)
      for (const secret of [key, "private text", "private bytes", "private name"]) assert.equal(description.includes(secret), false)
      assert.equal(await request("ses_b", hook), "")
    }
  }
  const reads = f.contextReads
  assert.doesNotMatch(await request("ses_a", "compaction"), /attachment:msg_/)
  assert.equal(await request("ses_b", "compaction"), "")
  const noMedia = await f.request("ses_a", "context", [Message.user("No files")])
  assert.ok(noMedia.tools.chatgpt_image)
  assert.doesNotMatch(JSON.stringify(noMedia.tools), /attachment:msg_/)
  assert.equal(await request("ses_a", "context", ["openai_image"]), "")
  assert.equal(await request("ses_a", "generate", []), "")
  assert.equal(f.contextReads, reads)
  await select("ses_error", "api")
  const failure = await request("ses_error", "context")
  assert.match(failure, /list unavailable/)
  assert.equal(failure.includes("secret-host-failure"), false)
  const started = Promise.withResolvers<AbortSignal>()
  f.loadContext(async (_input, options) => {
    const signal = options?.signal
    assert.ok(signal)
    started.resolve(signal)
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
  })
  const pending = request("ses_a", "context")
  const signal = await started.promise
  await cleanup?.()
  assert.equal(signal.aborted, true)
  assert.match(await pending, /list unavailable/)
  assert.equal(await request("ses_a", "context"), "")
})

for (const options of [{}, { defaultMode: "off" }, { defaultMode: "chatgpt" }, { allowExternalReferences: true }, { allowExternalReferences: false }]) {
  test(`without a key only the subscription executor is registered (${JSON.stringify(options)})`, async () => {
    const f = fixture(options)
    const cleanup = await plugin.setup(f.ctx)
    assert.deepEqual(f.operations.slice(0, 3), initOrder)
    assert.equal(f.catalog.has(native), false)
    assert.equal(f.catalog.has("unrelated_tool"), true)
    assert.deepEqual(f.tools.map(tool => tool.name), ["chatgpt_image"])
    assert.deepEqual([...f.commands.keys()], ["images"])
    assert.deepEqual([...f.hooks].sort(), ["compaction", "context", "generate"])
    assert.equal(JSON.stringify(f.tools).includes(key), false)
    if (options.defaultMode === "off") {
      await f.commands.get("images")!.execute({ sessionID: "ses_a" as ToolContext["sessionID"], prompt: { text: "chatgpt" }, delivery: "queue" })
    }
    const schema = (await f.request("ses_a", "context")).tools.chatgpt_image!.input as { properties: Record<string, { maxItems?: number }>; required: string[] }
    assert.equal(schema.properties.reference_images?.maxItems, 5)
    assert.equal(Object.hasOwn(schema.properties, "model"), false)
    assert.equal(Object.hasOwn(schema.properties, "allowExternalReferences"), false)
    assert.equal(Object.hasOwn(schema.properties, "defaultMode"), false)
    assert.deepEqual(schema.required, ["prompt", "output_path"])
    await cleanup?.()
  })
}

test("a configured key registers both directly gated tools without accessing OAuth or exposing the key", async () => {
  const f = fixture({ apiKey: key, allowExternalReferences: true })
  const cleanup = await plugin.setup(f.ctx)
  assert.deepEqual(f.operations.slice(0, 3), initOrder)
  assert.equal(f.catalog.has(native), false)
  assert.equal(f.catalog.has("unrelated_tool"), true)
  assert.deepEqual(f.tools.map(tool => tool.name), ["chatgpt_image", "openai_image"])
  assert.deepEqual([...f.commands.keys()], ["images"])
  assert.deepEqual([...f.hooks].sort(), ["compaction", "context", "generate"])
  assert.equal(JSON.stringify(f.tools).includes(key), false)
  await f.commands.get("images")!.execute({ sessionID: "ses_a" as ToolContext["sessionID"], prompt: { text: "api" }, delivery: "queue" })
  const schema = (await f.request("ses_a", "context")).tools.openai_image!.input as { properties: Record<string, unknown>; additionalProperties: boolean; required: string[] }
  assert.equal(schema.additionalProperties, false)
  assert.deepEqual(schema.required, ["prompt", "output_path"])
  for (const field of ["mode", "defaultMode", "apiKey", "endpoint", "baseURL", "stream", "allowExternalReferences", "enabledByDefault", "preset"]) assert.equal(Object.hasOwn(schema.properties, field), false)
  await cleanup?.()
})

for (const toolName of ["openai_image", "chatgpt_image"]) {
  test(`plugin cleanup revokes ${toolName} before any host call`, async () => {
    const f = fixture({ defaultMode: "api", apiKey: key })
    const cleanup = await plugin.setup(f.ctx)
    assert.equal(typeof cleanup, "function")
    await cleanup?.()
    const call: ToolContext = {
      sessionID: "ses_test" as ToolContext["sessionID"], agent: "build" as ToolContext["agent"],
      messageID: "msg_test" as ToolContext["messageID"], id: "call_test" as ToolContext["id"],
      signal: new AbortController().signal, async progress() { throw new Error("Unexpected progress after unload") },
      tool: { call() { throw new Error("Unexpected nested tool call") } },
    }
    await assert.rejects(f.catalog.get(toolName)!.execute({ prompt: "Test", output_path: "new.png" }, call), /cancelled/)
  })
}

for (const options of [
  { defaultMode: "api" }, { defaultMode: "api", apiKey: " " }, { defaultMode: "unknown", apiKey: key },
  { defaultMode: "api", apiKey: key, defaults: { n: 0 } },
  { defaultMode: "api", apiKey: key, defaults: { quality: "invalid" } },
  { defaultMode: "api", apiKey: key, defaults: { output_format: "bmp" } },
  { defaultMode: "api", apiKey: key, defaults: { stream: true } },
  { defaultMode: "api", apiKey: key, endpoint: "https://example.invalid" },
  { defaultMode: "api", apiKey: key, allowExternalReferences: "true" },
  { mode: "api", apiKey: key }, { enabledByDefault: false },
  { defaultMode: "off", mode: "chatgpt" }, { defaultMode: "api", apiKey: key, enabledByDefault: true },
  { defaultMode: "chatgpt", allowExternalReferences: null },
  { presets: { poster: { size: "3840x2160" } } },
]) {
  test(`invalid plugin options suppress native tools before validation without stale-tool fallback (${JSON.stringify(options).replaceAll(key, "[fake-key]")})`, async t => {
    const f = fixture(options)
    const warnings = t.mock.method(console, "warn", () => {})
    assert.equal(await plugin.setup(f.ctx), undefined)
    assert.deepEqual(f.operations, initOrder)
    assert.equal(f.catalog.has(native), false)
    assert.equal(f.catalog.has("unrelated_tool"), true)
    assert.deepEqual(f.tools, [])
    assert.equal(f.commands.size, 0)
    assert.deepEqual([...f.hooks].sort(), ["compaction", "context", "generate"])
    assert.equal(warnings.mock.callCount(), 1)
    assert.match(String(warnings.mock.calls[0]?.arguments[0]), /Invalid configuration; image tools disabled\. Check defaultMode/)
    assert.equal(JSON.stringify(warnings.mock.calls[0]?.arguments).includes(key), false)
  })
}

for (const options of [{}, { defaultMode: "api" }]) {
  test(`native calls captured before activation are blocked even on invalid configuration: ${JSON.stringify(options)}`, async t => {
    t.mock.method(console, "warn", () => {})
    const f = fixture(options)
    const cleanup = await plugin.setup(f.ctx)
    for (const tool of [native, legacy]) {
      for (const codemode of [true, false]) await assert.rejects(f.before(tool, codemode), /Native image generation is disabled/)
    }
    await f.before("unrelated_tool", false)
    const stale = Message.make({ role: "system", content: "Keep", tools: {
      add: [native, legacy, "chatgpt_image", "openai_image", "lookup"].map(name => ({ name, description: name, inputSchema: {} })),
    } })
    const event = await f.request("ses_a", "context", [stale])
    const [message] = event.messages
    assert.ok(message?.role === "system")
    assert.deepEqual(message.tools?.add.map(tool => tool.name), ["lookup"])
    await cleanup?.()
  })
}

for (const options of [{}, { defaultMode: "api", apiKey: key }, { defaultMode: "api" }]) {
  test(`tool transforms replay suppression and remain owned by the plugin scope (${options.defaultMode ?? "default"}, key=${"apiKey" in options})`, async t => {
    t.mock.method(console, "warn", () => {})
    const f = fixture(options)
    assert.equal(f.catalog.has(native), true)
    const cleanup = await plugin.setup(f.ctx)
    const selected = f.tools.map(tool => tool.name)
    for (let i = 0; i < 3; i++) {
      f.reload()
      assert.equal(f.catalog.has(native), false)
      assert.equal(f.catalog.has(legacy), false)
      assert.equal(f.catalog.has("unrelated_tool"), true)
      assert.deepEqual(f.tools.map(tool => tool.name), selected)
    }
    await cleanup?.()
    f.disposeScope()
    assert.deepEqual([...f.catalog.keys()], [native, legacy, "unrelated_tool"])
  })
}
