import assert from "node:assert/strict"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { test } from "node:test"
import { setImmediate } from "node:timers/promises"
import { Connection, Credential } from "@opencode/plugin"
import { connection, credential, defaultInput, imageResponse, png, subscriptionTool } from "./fixtures/tool.ts"

const otherAccount = Connection.CredentialInfo.make({ ...connection, id: Credential.ID.make("cred_other") })

test("writes the image and returns a native file attachment with honest model metadata", async t => {
  const f = await subscriptionTool(t)
  const result = await f.run()
  assert.deepEqual(await readFile(join(f.directory, defaultInput.output_path)), png)
  assert.deepEqual(f.actions, ["chatgpt_image", "edit"])
  assert.deepEqual(f.permissions[0]?.resources, ["gpt-image-2"])
  const absolute = join(f.directory, defaultInput.output_path).replaceAll("\\", "/")
  assert.deepEqual(f.permissions[1]?.resources, [defaultInput.output_path, absolute])
  assert.deepEqual(f.permissions[1]?.save, [absolute])
  assert.equal(f.requests.length, 1)
  assert.equal(result.metadata?.effective_model, null)
  assert.equal(result.metadata?.requested_model, "gpt-image-2")
  assert.ok(Array.isArray(result.content))
  assert.equal(result.content[1]?.type, "file")
  assert.equal(JSON.stringify([result, f.updates, f.permissions]).includes(credential.access), false)
})

test("reference reads are authorized and uploaded for editing", async t => {
  const f = await subscriptionTool(t)
  await writeFile(join(f.directory, "reference.png"), png)
  await f.run({ ...defaultInput, reference_images: ["reference.png"], background: "transparent" })
  assert.deepEqual(f.actions, ["chatgpt_image", "edit", "read"])
  assert.match(f.requests[0]!.url, /\/images\/edits$/)
  const request = JSON.parse(String(f.requests[0]!.body))
  assert.deepEqual(request.images, [{ image_url: `data:image/png;base64,${png.toString("base64")}` }])
  assert.equal(request.background, "transparent")
})

test("subscription uploads submitted attachment bytes without source-path access", async t => {
  const f = await subscriptionTool(t, { allowExternalReferences: false })
  f.ctx.session.context = async ({ sessionID }) => {
    assert.equal(sessionID, f.call.sessionID)
    assert.deepEqual(f.actions, ["chatgpt_image", "edit", "read"])
    return [{
      id: "msg_photo", type: "user", text: "Edit this", time: { created: 0 },
      files: [{ data: png.toString("base64"), mime: "image/png", source: { type: "inline" } }],
    }]
  }
  await f.run({ ...defaultInput, reference_images: ["attachment:msg_photo:1"] })
  assert.match(f.requests[0]!.url, /\/images\/edits$/)
  assert.deepEqual(JSON.parse(String(f.requests[0]!.body)).images, [{ image_url: `data:image/png;base64,${png.toString("base64")}` }])
  assert.equal(f.credentialReads, 1)
})

for (const spelling of ["relative", "absolute"]) {
  test(`subscription checks ${spelling} output rules before credentials or dispatch`, async t => {
    const f = await subscriptionTool(t)
    const path = spelling === "relative" ? defaultInput.output_path : join(f.directory, defaultInput.output_path).replaceAll("\\", "/")
    f.permission(async input => { if (input.action === "edit" && input.resources.includes(path)) throw new Error("output denied") })
    await assert.rejects(f.run(), /output denied/)
    assert.equal(f.requests.length, 0)
    assert.equal(f.credentialReads, 0)
  })
}

test("existing outputs fail before spending quota", async t => {
  const f = await subscriptionTool(t)
  await writeFile(join(f.directory, "exists.png"), "keep")
  await assert.rejects(f.run({ ...defaultInput, output_path: "exists.png" }), /already exists/)
  assert.equal(f.credentialReads, 0)
  assert.equal(f.requests.length, 0)
  assert.equal(await readFile(join(f.directory, "exists.png"), "utf8"), "keep")
})

test("subscription checks the destination again after approval and before spending quota", async t => {
  const f = await subscriptionTool(t)
  t.mock.method(f.call, "progress", () => writeFile(join(f.directory, "new.png"), "user file"))
  await assert.rejects(f.run({ prompt: "Test", output_path: "new.png" }), /already exists/)
  assert.equal(f.requests.length, 0)
  assert.equal(await readFile(join(f.directory, "new.png"), "utf8"), "user file")
})

test("the subscription tool reports a save failure after consuming a request", async t => {
  const f = await subscriptionTool(t)
  const path = join(f.directory, "new.png")
  f.fetch(async () => {
    await writeFile(path, "user file")
    return imageResponse()
  })
  await assert.rejects(f.run({ prompt: "Test", output_path: "new.png" }), /do not automatically retry/i)
  assert.equal(f.requests.length, 1)
  assert.equal(await readFile(path, "utf8"), "user file")
})

for (const extra of [{ background: null }, { background: "wrong" }, { model: "gpt-image-2.5-sunburst" }]) {
  test(`invalid subscription input fails before approval: ${JSON.stringify(extra)}`, async t => {
    const f = await subscriptionTool(t)
    await assert.rejects(f.run({ ...defaultInput, ...extra }))
    assert.equal(f.requests.length, 0)
    assert.equal(f.credentialReads, 0)
    assert.deepEqual(f.permissions, [])
  })
}

test("account-resolution failure does not write output or dispatch a request", async t => {
  const f = await subscriptionTool(t)
  t.mock.method(f.ctx.integration.connection, "resolve", async () => undefined)
  await assert.rejects(f.run(), /Codex browser or device/)
  assert.equal(f.requests.length, 0)
  await assert.rejects(readFile(join(f.directory, defaultInput.output_path)), { code: "ENOENT" })
})

for (const when of ["before resolution", "during progress"] as const) {
  test(`a company identity taking over ${when} blocks a retained personal Codex login`, async t => {
    const f = await subscriptionTool(t)
    const get = f.ctx.integration.get
    const takeover = () => {
      f.ctx.integration.get = async (...args) => {
        const info = await get(...args)
        info.data.methods = [{ type: "oauth", id: "identity:company", label: "Company SSO" }]
        return info
      }
    }
    if (when === "before resolution") takeover()
    else t.mock.method(f.call, "progress", async () => takeover())
    await assert.rejects(f.run(), /Codex browser or device|account changed/)
    assert.equal(f.credentialReads, when === "before resolution" ? 0 : 1)
    assert.equal(f.requests.length, 0)
  })
}

test("subscription rejects an account switch during progress without refreshing a replacement", async t => {
  const f = await subscriptionTool(t)
  let selected = connection
  t.mock.method(f.ctx.integration.connection, "active", async () => selected)
  t.mock.method(f.call, "progress", async () => {
    await setImmediate()
    selected = otherAccount
  })
  await assert.rejects(f.run(), /account changed/)
  assert.equal(f.credentialReads, 1)
  assert.equal(f.requests.length, 0)
})

test("account selection is confirmed after the post-approval location read", async t => {
  const f = await subscriptionTool(t)
  const get = f.ctx.session.get
  let selected = connection
  t.mock.method(f.ctx.integration.connection, "active", async () => selected)
  f.ctx.session.get = async (...args) => {
    if (f.credentialReads) selected = otherAccount
    return get(...args)
  }
  await assert.rejects(f.run(), /account changed/)
  assert.equal(f.requests.length, 0)
})

test("a session move during account confirmation blocks subscription dispatch", async t => {
  const f = await subscriptionTool(t)
  t.mock.method(f.ctx.integration.connection, "active", async () => {
    if (f.credentialReads) f.move(join(f.directory, "moved"))
    return connection
  })
  await assert.rejects(f.run(), /session moved/)
  assert.equal(f.credentialReads, 1)
  assert.equal(f.requests.length, 0)
})

for (const kind of ["session", "unload", "timeout"] as const) {
  test(`${kind} during initial account selection prevents a later refresh`, async t => {
    const f = await subscriptionTool(t)
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const selection = Promise.withResolvers<typeof connection>()
    t.mock.method(f.ctx.integration.connection, "active", () => {
      f.cancel(kind)
      return selection.promise
    })
    await assert.rejects(f.run(), { category: kind === "timeout" ? "timeout" : "cancelled", outcome: "not_submitted" })
    selection.resolve(connection)
    await setImmediate()
    assert.equal(f.credentialReads, 0)
    assert.equal(f.requests.length, 0)
  })
}

test("timeout stops waiting for a stalled host refresh and never dispatches after late completion", async t => {
  const f = await subscriptionTool(t)
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const refresh = Promise.withResolvers<typeof credential>()
  t.mock.method(f.ctx.integration.connection, "resolve", () => {
    f.cancel("timeout")
    return refresh.promise
  })
  await assert.rejects(f.run(), { category: "timeout", outcome: "not_submitted" })
  assert.equal(f.requests.length, 0)
  refresh.resolve(credential)
  await setImmediate()
  assert.equal(f.requests.length, 0)
  await assert.rejects(readFile(join(f.directory, defaultInput.output_path)), { code: "ENOENT" })
})
