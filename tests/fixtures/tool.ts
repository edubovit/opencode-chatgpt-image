import assert from "node:assert/strict"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { TestContext } from "node:test"
import { Connection, Credential, Integration } from "@opencode/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import { parseConfig, type ImageMode } from "../../src/config.ts"
import { createImageTool, type ImageContext } from "../../src/tool.ts"
import type { ImageRoute } from "../../src/tool-input.ts"
import { PNG as png } from "./image-transport.ts"

export { png }
export const defaultInput = { prompt: "A synthetic blue circle", output_path: "output/new.png" }
export const key = "synthetic-api-key-never-live"
export const connection = Connection.CredentialInfo.make({
  type: "credential", id: Credential.ID.make("cred_test"), label: "Test", method: "oauth",
})
export const credential = Credential.OAuth.make({
  type: "oauth", methodID: Integration.MethodID.make("chatgpt-browser"),
  access: "test-token", refresh: "test-refresh", expires: Date.now() + 3_600_000,
})

export const openAIIntegration: ImageContext["integration"]["get"] = async ({ integrationID }) => {
  assert.equal(integrationID, "openai")
  return {
    location: { directory: "/test" },
    data: {
      id: integrationID, name: "OpenAI", connections: [connection],
      methods: ["chatgpt-browser", "chatgpt-headless"].map(id => ({ type: "oauth" as const, id, label: id })),
    },
  }
}

export function imageResponse(bytes = png, count = 1) {
  return Response.json({ data: Array(count).fill({ b64_json: bytes.toString("base64") }) })
}

export async function tempDirectory(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "image-tool-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return realpath(directory)
}

type Options = { allowExternalReferences?: boolean }

export function subscriptionTool(t: TestContext, options: Options = {}) {
  return world(t, { name: "chatgpt_image" }, parseConfig(options).allowExternalReferences)
}

export function apiTool(t: TestContext, options: Options & { defaults?: Record<string, unknown>; defaultMode?: ImageMode } = {}) {
  const { apiKey, defaults, allowExternalReferences } = parseConfig({ defaultMode: "api", apiKey: ` ${key} `, ...options })
  assert.ok(apiKey)
  return world(t, { name: "openai_image", apiKey, defaults }, allowExternalReferences)
}

async function world(t: TestContext, route: ImageRoute, allowExternalReferences: boolean) {
  const directory = await tempDirectory(t)
  const controller = new AbortController()
  const lifetime = new AbortController()
  const timeoutMs = 10_000
  const permissions: Parameters<ImageContext["permission"]["assert"]>[0][] = []
  const updates: unknown[] = []
  const requests: { url: string; body: RequestInit["body"] }[] = []
  let location = directory
  let credentialReads = 0
  let permission: ImageContext["permission"]["assert"] = async () => {}
  let fetcher: typeof fetch = async () => imageResponse()
  const noOAuth = async () => {
    credentialReads++
    throw new Error("API mode must not read host OAuth")
  }
  const ctx: ImageContext = {
    location: { directory, project: { id: "project_test", directory } },
    session: {
      async context() { return [] },
      async get() {
        return {
          id: "ses_test", projectID: "project_test", location: { directory: location },
          cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 0, updated: 0 },
        }
      },
    },
    integration: {
      get: route.name === "openai_image" ? noOAuth : openAIIntegration,
      connection: route.name === "openai_image" ? { active: noOAuth, resolve: noOAuth } : {
        async active() { return connection },
        async resolve() { credentialReads++; return credential },
      },
    },
    permission: {
      async assert(input) {
        assert.ok(!Object.hasOwn(input, "metadata") || (typeof input.metadata === "object" && input.metadata !== null))
        permissions.push(input)
        await permission(input)
      },
    },
  }
  const call: ToolContext = {
    sessionID: "ses_test" as ToolContext["sessionID"], agent: "build" as ToolContext["agent"],
    messageID: "msg_test" as ToolContext["messageID"], id: "call_test" as ToolContext["id"],
    signal: controller.signal, async progress(update) { updates.push(update) },
    tool: { call() { throw new Error("Unexpected nested tool call") } },
  }
  const token = route.name === "openai_image" ? key : credential.access
  const tool = createImageTool(ctx, lifetime.signal, route, {
    timeoutMs, allowExternalReferences,
    async fetcher(url, init) {
      requests.push({ url: String(url), body: init?.body })
      assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${token}`)
      return fetcher(url, init)
    },
  })
  return {
    directory, permissions, updates, requests, ctx, call, tool,
    get credentialReads() { return credentialReads },
    get actions() { return permissions.map(input => input.action) },
    move(value: string) { location = value },
    fetch(value: typeof fetch) { fetcher = value },
    permission(value: typeof permission) { permission = value },
    cancel(kind: "session" | "unload" | "timeout") {
      if (kind === "timeout") t.mock.timers.tick(timeoutMs)
      else if (kind === "session") controller.abort()
      else lifetime.abort()
    },
    run(input: unknown = defaultInput) { return tool.execute(input, call) },
  }
}
