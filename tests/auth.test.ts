import assert from "node:assert/strict"
import { test } from "node:test"
import { Connection, Credential, Integration } from "@opencode/plugin"
import { prepareCodexAuth, type Connections } from "../src/auth.ts"
import { openAIIntegration } from "./fixtures/tool.ts"

const connection = Connection.CredentialInfo.make({ type: "credential", id: Credential.ID.make("cred_test"), label: "Test", method: "oauth" })
const shared = Connection.CredentialInfo.make({ ...connection, experimental: { identity: "secret-identity" } })
const credential = (method = "chatgpt-browser", metadata: Record<string, unknown> = { accountID: "test-account" }) => Credential.OAuth.make({
  type: "oauth", methodID: Integration.MethodID.make(method), access: "test-access", refresh: "test-refresh",
  expires: Date.now() + 3_600_000, metadata,
})

function prepare(connection: Connections, signal = new AbortController().signal) {
  return prepareCodexAuth({ connection, get: openAIIntegration }, signal)
}

function createAuthResolver(connections: Connections) {
  return async () => {
    const confirmAuth = await prepare(connections)
    return confirmAuth()
  }
}

for (const method of ["chatgpt-browser", "chatgpt-headless"]) {
  test(`reuses the active host-managed ${method} credential`, async () => {
    let reads = 0
    const resolve = createAuthResolver({
      async active(id) { assert.equal(id, "openai"); return connection },
      async resolve(value) { assert.equal(value, connection); reads++; return credential(method) },
    })
    assert.deepEqual(await resolve(), { accessToken: "test-access", accountId: "test-account" })
    assert.deepEqual(await resolve(), { accessToken: "test-access", accountId: "test-account" })
    assert.equal(reads, 2)
  })
}

test("concurrent invocations follow their own active-account checks", async () => {
  const second = Connection.CredentialInfo.make({ ...connection, id: Credential.ID.make("cred_second") })
  let active = connection
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const resolve = createAuthResolver({ async active() { return active }, async resolve(value) {
    if (value === connection) { started.resolve(); await release.promise }
    return { ...credential(), access: value === second ? "second-token" : "first-token" }
  } })
  const firstResult = resolve()
  await started.promise
  active = second
  const secondResult = resolve()
  release.resolve()
  await assert.rejects(firstResult, /account changed/)
  assert.equal((await secondResult).accessToken, "second-token")
})

test("zero expiry means no lifetime supplied by the issuer", async () => {
  const resolve = createAuthResolver({ async active() { return connection }, async resolve() { return { ...credential(), expires: 0 } } })
  assert.equal((await resolve()).accessToken, "test-access")
})

test("rejects a credential that expires while confirming the active account", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000 })
  let selections = 0
  const confirmAuth = await prepare({
    async active() {
      if (++selections === 2) t.mock.timers.tick(100)
      return connection
    },
    async resolve() { return { ...credential(), expires: Date.now() + 100 } },
  }, new AbortController().signal)
  await assert.rejects(confirmAuth(), /expired Codex credential/)
})

test("cancellation during active connection selection prevents credential resolution", async () => {
  const controller = new AbortController()
  const selection = Promise.withResolvers<typeof connection>()
  let resolutions = 0
  const pending = prepare({
    active() { return selection.promise },
    async resolve() { resolutions++; return credential() },
  }, controller.signal)
  controller.abort(new Error("secret-abort-reason"))
  selection.resolve(connection)
  await assert.rejects(pending, error => {
    assert.ok(error instanceof Error)
    assert.equal(error.name, "AbortError")
    assert.doesNotMatch(error.stack ?? "", /secret-/)
    assert.equal(error.cause, undefined)
    return true
  })
  assert.equal(resolutions, 0)
})

test("rejects a shared identity before resolving or refreshing it", async () => {
  let resolutions = 0
  const resolve = createAuthResolver({
    async active() { return shared },
    async resolve() { resolutions++; return credential() },
  })
  await assert.rejects(resolve(), error => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /Codex browser or device login/)
    assert.doesNotMatch(error.stack ?? "", /secret-identity/)
    return true
  })
  assert.equal(resolutions, 0)
})

test("rejects a shared identity at confirmation even with the same credential ID", async () => {
  let active = connection
  const confirmAuth = await prepare({
    async active() { return active },
    async resolve() { return credential() },
  }, new AbortController().signal)
  active = shared
  await assert.rejects(confirmAuth(), /account changed/)
})

test("the resolved login method itself must still be offered at confirmation", async () => {
  const methods = await openAIIntegration({ integrationID: "openai" })
  const confirm = await prepareCodexAuth({
    async get() { return methods },
    connection: { async active() { return connection }, async resolve() { return credential() } },
  }, new AbortController().signal)
  methods.data.methods = [{ type: "oauth", id: "chatgpt-headless", label: "Device only" }]
  await assert.rejects(confirm(), /account changed/)
})

test("an integration lookup failure does not refresh or expose credentials", async () => {
  let attempts = 0
  await assert.rejects(prepareCodexAuth({
    async get() { throw new Error("secret-identity") },
    connection: { async active() { return connection }, async resolve() { attempts++; return credential() } },
  }, new AbortController().signal), error => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /could not confirm/i)
    assert.doesNotMatch(error.stack ?? "", /secret-identity/)
    return true
  })
  assert.equal(attempts, 0)
})

for (const active of [undefined, { type: "env", name: "OPENAI_API_KEY" }, { ...connection, method: "key" }, { ...connection, method: "external" }] as const) {
  test(`rejects non-Codex connections before resolving: ${JSON.stringify(active)}`, async () => {
    const resolve = createAuthResolver({ async active() { return active }, async resolve() { assert.fail("must not resolve") } })
    await assert.rejects(resolve(), /Codex browser or device login/)
  })
}

for (const value of [
  undefined,
  Credential.Key.make({ type: "key", key: "test-api-key" }),
  credential("chatgpt-token-sharing"),
  { ...credential("chatgpt-token-sharing"), expires: 0 },
  credential("oauth"),
  credential("chatgpt-browser", { clientID: "client" }),
  credential("chatgpt-headless", { scopes: [] }),
  { ...credential(), access: "" },
  { ...credential(), access: "token\r\nunsafe" },
  { ...credential(), expires: Date.now() - 100 },
  { ...credential(), expires: -1 },
  { ...credential(), expires: Infinity },
  credential("chatgpt-browser", { accountID: 123 }),
  credential("chatgpt-browser", { accountID: "bad\nheader" }),
]) {
  test(`rejects unusable credential ${value?.type}/${value?.type === "oauth" ? value.methodID : "none"}`, async () => {
    const resolve = createAuthResolver({ async active() { return connection }, async resolve() { return value } })
    await assert.rejects(resolve(), /Codex|account metadata/)
  })
}

test("allows a legacy credential without optional account metadata", async () => {
  const resolve = createAuthResolver({ async active() { return connection }, async resolve() { return credential("chatgpt-browser", {}) } })
  assert.deepEqual(await resolve(), { accessToken: "test-access" })
})

test("aborts when the active account changes during resolution", async () => {
  let calls = 0
  const resolve = createAuthResolver({
    async active() { return ++calls === 1 ? connection : undefined },
    async resolve() { return credential() },
  })
  await assert.rejects(resolve(), /account changed/)
})

test("does not disclose host resolution errors or keep a failed pending resolution", async () => {
  let calls = 0
  const resolve = createAuthResolver({
    async active() { return connection },
    async resolve() { if (++calls === 1) throw new Error("secret-token secret-email"); return credential() },
  })
  await assert.rejects(resolve(), error => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /could not resolve or refresh/)
    assert.doesNotMatch(error.stack ?? "", /secret-/)
    assert.equal(error.cause, undefined)
    return true
  })
  assert.equal((await resolve()).accessToken, "test-access")
})
