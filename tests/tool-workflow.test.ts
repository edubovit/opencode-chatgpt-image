import assert from "node:assert/strict"
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { test } from "node:test"
import { setImmediate } from "node:timers/promises"
import { ImageRequestError } from "../src/image-response.ts"
import { apiTool, credential, defaultInput, imageResponse, key, png, subscriptionTool, tempDirectory } from "./fixtures/tool.ts"

for (const [name, fixture] of [["chatgpt_image", subscriptionTool], ["openai_image", apiTool]] as const) {
  test(`${name} rejects malformed arguments before asking permission or dispatching`, async t => {
    const f = await fixture(t)
    const limit = name === "openai_image" ? 16 : 5
    for (const input of [
      null, {}, { ...defaultInput, prompt: " " }, { ...defaultInput, output_path: "~/image.png" },
      { ...defaultInput, reference_image: "photo.png" }, { ...defaultInput, reference_images: null },
      { ...defaultInput, reference_images: [null] }, { ...defaultInput, reference_images: Array(limit + 1).fill("attachment:msg_photo:1") },
    ]) {
      await assert.rejects(f.run(input), JSON.stringify(input))
    }
    assert.deepEqual(f.permissions, [])
    assert.equal(f.credentialReads, 0)
    assert.equal(f.requests.length, 0)
  })

  const approvals = [name, "edit", "read"]
  for (const [index, action] of approvals.entries()) {
    test(`${name}: denying ${action} blocks reference reads, credentials, dispatch and output`, async t => {
      const f = await fixture(t)
      // Reading this file before approval would fail image validation instead of propagating the denial.
      await writeFile(join(f.directory, "reference.png"), "invalid image")
      const context = t.mock.method(f.ctx.session, "context")
      const input = { ...defaultInput, reference_images: ["reference.png", "attachment:msg_photo:1"] }
      const denial = new Error("permission denied")
      f.permission(async request => { if (request.action === action) throw denial })
      await assert.rejects(f.run(input), error => error === denial)
      assert.deepEqual(f.actions, approvals.slice(0, index + 1))
      assert.equal(context.mock.callCount(), 0)
      assert.equal(f.credentialReads, 0)
      assert.equal(f.requests.length, 0)
      await assert.rejects(lstat(join(f.directory, "output")), { code: "ENOENT" })
    })
  }

  test(`${name} only hydrates approved attachments and never falls back to text when one is missing`, async t => {
    const f = await fixture(t)
    const input = { ...defaultInput, reference_images: ["attachment:msg_missing:1"] }
    let contextReads = 0
    f.ctx.session.context = async () => { contextReads++; return [] }
    const denial = new Error("attachment read denied")
    f.permission(async input => { if (input.action === "read") throw denial })
    await assert.rejects(f.run(input), error => error === denial)
    assert.equal(contextReads, 0)
    f.permission(async () => {})
    await assert.rejects(f.run(input), /unavailable/)
    assert.equal(contextReads, 1)
    assert.equal(f.credentialReads, 0)
    assert.equal(f.requests.length, 0)
  })

  test(`${name} permits external references by default, supports disabling them and rejects external output`, async t => {
    const outside = await tempDirectory(t)
    const reference = join(outside, "source.png")
    await writeFile(reference, png)
    const input = { ...defaultInput, reference_images: [reference] }
    const blocked = await fixture(t, { allowExternalReferences: false })
    await assert.rejects(blocked.run(input), /within the session directory/)
    assert.equal(blocked.credentialReads, 0)
    assert.equal(blocked.requests.length, 0)

    const f = await fixture(t)
    await f.run(input)
    assert.deepEqual(f.actions, [name, "edit", "external_directory", "read"])
    assert.deepEqual(f.permissions.at(-1)?.resources, [reference.replaceAll("\\", "/")])
    assert.equal(f.requests.length, 1)
    await assert.rejects(f.run({ ...defaultInput, output_path: join(outside, "new.png") }), /within the session directory/)
    assert.equal(f.requests.length, 1)
  })

  test(`${name} rejects workspace connectors before resolving host paths`, async t => {
    const f = await fixture(t)
    const directory = join(f.directory, "not-on-server")
    f.ctx.location = { ...f.ctx.location, directory, workspaceID: "workspace_test" }
    f.move(directory)
    await assert.rejects(f.run(), /server-local Location/)
    assert.deepEqual(f.permissions, [])
    assert.equal(f.credentialReads, 0)
    assert.equal(f.requests.length, 0)
  })

  test(`${name} stops before dispatch when the session moves during progress`, async t => {
    const f = await fixture(t)
    t.mock.method(f.call, "progress", async () => {
      await setImmediate()
      f.move(join(f.directory, "moved"))
    })
    await assert.rejects(f.run(), /session moved/)
    assert.equal(f.requests.length, 0)
  })

  test(`${name} does not save at a stale location after dispatch`, async t => {
    const f = await fixture(t)
    f.fetch(async () => {
      f.move(join(f.directory, "moved"))
      return imageResponse()
    })
    await assert.rejects(f.run(), /session moved/)
    assert.equal(f.requests.length, 1)
    await assert.rejects(lstat(join(f.directory, "output")), { code: "ENOENT" })
  })

  for (const kind of ["session", "unload", "timeout"] as const) {
    const category = kind === "timeout" ? "timeout" : "cancelled"
    test(`${name} ${kind} while awaiting permission prevents late approvals and dispatch`, async t => {
      const f = await fixture(t)
      t.mock.timers.enable({ apis: ["setTimeout"] })
      const permission = Promise.withResolvers<void>()
      f.permission(() => {
        f.cancel(kind)
        return permission.promise
      })
      await assert.rejects(f.run(), { category, phase: "local", outcome: "not_submitted" })
      assert.deepEqual(f.actions, [name])
      permission.resolve()
      await setImmediate()
      assert.deepEqual(f.actions, [name])
      assert.equal(f.credentialReads, 0)
      assert.equal(f.requests.length, 0)
      await assert.rejects(lstat(join(f.directory, "output")), { code: "ENOENT" })
    })

    test(`${name} ${kind} aborts the pending request without exposing credentials or saving`, async t => {
      const f = await fixture(t)
      t.mock.timers.enable({ apis: ["setTimeout"] })
      const secret = name === "openai_image" ? key : credential.access
      f.fetch(async (_, init) => new Promise<Response>((_, reject) => {
        assert.ok(init?.signal)
        init.signal.addEventListener("abort", () => reject(new Error(secret)), { once: true })
        f.cancel(kind)
      }))
      await assert.rejects(f.run(), error => {
        assert.ok(error instanceof ImageRequestError)
        assert.equal(error.category, category)
        assert.equal(error.phase, "dispatch")
        assert.equal(error.outcome, "ambiguous")
        assert.equal(error.message.includes(secret), false)
        return true
      })
      assert.equal(f.requests.length, 1)
      await assert.rejects(lstat(join(f.directory, "output")), { code: "ENOENT" })
    })
  }
}

test("relative output uses the server-local Location rather than the project root", async t => {
  const f = await subscriptionTool(t)
  const directory = join(f.directory, "nested")
  await mkdir(directory)
  f.ctx.location = { ...f.ctx.location, directory }
  f.move(directory)
  await f.run()
  assert.deepEqual(await readFile(join(directory, defaultInput.output_path)), png)
  await assert.rejects(lstat(join(f.directory, "output")), { code: "ENOENT" })
})

test("a plugin instance cannot lend its worktree to another session location", async t => {
  const f = await subscriptionTool(t)
  f.move(join(f.directory, "different"))
  await assert.rejects(f.run(), /does not match the session/)
  assert.deepEqual(f.permissions, [])
  assert.equal(f.credentialReads, 0)
  assert.equal(f.requests.length, 0)
})

for (const [method, kind, fixture] of [["get", "unload", apiTool], ["context", "session", subscriptionTool]] as const) {
  test(`${kind} cancellation aborts the host session.${method} operation before dispatch`, async t => {
    const f = await fixture(t)
    let hostAborted = false
    f.ctx.session[method] = async (_, options) => {
      const signal = options?.signal
      assert.ok(signal)
      return new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => { hostAborted = true; reject(signal.reason) }, { once: true })
        f.cancel(kind)
      })
    }
    await assert.rejects(f.run({ ...defaultInput, reference_images: ["attachment:msg_photo:1"] }), /cancelled/)
    assert.ok(hostAborted)
    if (method === "get") assert.deepEqual(f.permissions, [])
    assert.equal(f.credentialReads, 0)
    assert.equal(f.requests.length, 0)
  })
}
