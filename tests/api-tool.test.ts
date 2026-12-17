import assert from "node:assert/strict"
import dns from "node:dns/promises"
import https, { type RequestOptions } from "node:https"
import type { IncomingMessage } from "node:http"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { lstat, mkdir, open, readFile, rename, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { test } from "node:test"
import { gifFixture, svgFixture } from "./fixtures/formats.ts"
import { apiTool, defaultInput, imageResponse, key, png, tempDirectory } from "./fixtures/tool.ts"

const jpeg = Buffer.from("/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD50ooor8MP9Uz/2Q==", "base64")
const webp = Buffer.from("UklGRhwAAABXRUJQVlA4TA8AAAAvAAAAAAcQ/Y/+ByKi/wEA", "base64")

async function fileBytes(file: FormDataEntryValue | null | undefined) {
  assert.ok(file instanceof File)
  return Buffer.from(await file.arrayBuffer())
}

for (const [format, bytes, mime] of [["svg", svgFixture, "image/svg+xml"], ["gif", gifFixture, "image/gif"]] as const) {
  test(`${format} saves exact bytes, uses its MIME and never overwrites`, async t => {
    const f = await apiTool(t)
    f.fetch(async () => imageResponse(bytes))
    const input = {
      prompt: "Synthetic loop or icon", output_path: `new.${format}`, output_format: format, complexity: "low", size: "auto",
      ...(format === "gif" ? { frame_count: 2, frame_duration_ms: 200 } : { svg_model: "gpt-6-astra" }),
    }
    const result = await f.run(input)
    assert.deepEqual(await readFile(join(f.directory, input.output_path)), bytes)
    assert.ok(Array.isArray(result.content))
    assert.ok(result.content[1]?.type === "file")
    assert.equal(result.content[1].mime, mime)
    assert.equal(result.metadata?.complexity, "low")
    assert.deepEqual(f.permissions[0]?.resources, format === "svg" ? ["gpt-image-2.6-sunburst", "gpt-6-astra"] : ["gpt-image-2.6-sunburst"])
    await assert.rejects(f.run(input), /already exists/)
    assert.equal(f.requests.length, 1)
  })
}

test("SVG authoring-model denial blocks dispatch, without fallback", async t => {
  const f = await apiTool(t)
  const denial = new Error("Authoring model denied")
  f.permission(async input => { if (input.resources.includes("gpt-6-astra")) throw denial })
  await assert.rejects(f.run({ ...defaultInput, output_path: "new.svg", output_format: "svg", svg_model: "gpt-6-astra" }), error => error === denial)
  assert.equal(f.requests.length, 0)
})

test("the API tool can use a key retained under an off default without host OAuth or exposing the key", async t => {
  const f = await apiTool(t, { defaultMode: "off" })
  f.fetch(async () => {
    assert.deepEqual(f.actions, ["openai_image", "edit"])
    await assert.rejects(lstat(join(f.directory, "output")), { code: "ENOENT" })
    return imageResponse()
  })
  const result = await f.run()
  assert.equal(f.credentialReads, 0)
  assert.equal(f.requests.length, 1)
  assert.equal(f.requests[0]!.url, "https://api.openai.com/v1/images/generations")
  assert.deepEqual(JSON.parse(String(f.requests[0]!.body)), {
    prompt: defaultInput.prompt, model: "gpt-image-2.6-sunburst", quality: "max", size: "3840x2160",
    output_format: "png", n: 1, background: "auto",
  })
  assert.deepEqual(f.permissions[0]?.resources, ["gpt-image-2.6-sunburst"])
  const absolute = join(f.directory, defaultInput.output_path).replaceAll("\\", "/")
  assert.deepEqual(f.permissions[1]?.resources, [defaultInput.output_path, absolute])
  assert.deepEqual(f.permissions[1]?.save, [absolute])
  assert.deepEqual(await readFile(join(f.directory, defaultInput.output_path)), png)
  assert.equal(result.metadata?.requested_model, "gpt-image-2.6-sunburst")
  assert.equal(result.metadata?.effective_model, undefined)
  assert.ok(Array.isArray(result.content))
  assert.equal(result.content[1]?.type, "file")
  assert.equal(JSON.stringify([f.tool, result, f.updates, f.permissions]).includes(key), false)
})

test("configured end-user identifiers are private to the image request", async t => {
  const identifiers = { user: "synthetic-end-user", safety_identifier: "synthetic-private-identifier" }
  const f = await apiTool(t, { defaults: identifiers })
  const result = await f.run()
  const body = JSON.parse(String(f.requests[0]!.body))
  assert.equal(body.user, identifiers.user)
  assert.equal(body.safety_identifier, identifiers.safety_identifier)
  const visible = JSON.stringify([f.tool, result, f.updates, f.permissions])
  for (const id of Object.values(identifiers)) assert.ok(!visible.includes(id))
})

test("reference calls explain how to clear inherited moderation and null resolves it", async t => {
  const f = await apiTool(t, { defaults: { moderation: "low" } })
  await writeFile(join(f.directory, "reference.png"), png)
  const input = { ...defaultInput, reference_images: ["reference.png"] }
  const clearModeration = /moderation\W+null/i
  await assert.rejects(f.run(input), (error: Error) => {
    assert.match(error.message, clearModeration)
    assert.match(error.message, /no (?:image API )?request (?:was )?submitted/i)
    return true
  })
  assert.equal(f.requests.length, 0)
  assert.equal(f.permissions.length, 0)
  for (const term of [/defaults/i, /identity/i, /style/i, /editing/i, clearModeration]) assert.match(f.tool.description, term)
  const props = (f.tool.input as { properties: Record<string, { description: string; default?: unknown }> }).properties
  assert.match(props.reference_images!.description, clearModeration)
  assert.match(props.moderation!.description, /pass\W+null/i)
  assert.equal(props.moderation!.default, "low")
  await f.run({ ...input, moderation: null })
  assert.equal(f.requests.length, 1)
  const body = f.requests[0]!.body
  assert.ok(body instanceof FormData)
  assert.equal(body.has("moderation"), false)
})

test("mask guidance names the artifact and recommends markup without automatic substitution", async t => {
  const f = await apiTool(t)
  const properties = (f.tool.input as { properties: Record<string, { description: string }> }).properties
  assert.match(properties.mask!.description, /black\W+filled/i)
  assert.match(properties.mask!.description, /prefer\W+markup/i)
  assert.match(properties.mask!.description, /without\W+approval/i)
  assert.match(properties.markup!.description, /pixel/i)
  assert.match(properties.markup!.description, /(?:without|no|not)\W+guarantee/i)
  assert.equal(f.requests.length, 0)
})

test("API uploads multiple attachments in selected order and an attached PNG mask", async t => {
  const f = await apiTool(t, { allowExternalReferences: false })
  let contextReads = 0
  f.ctx.session.context = async ({ sessionID }) => {
    contextReads++
    assert.deepEqual(f.actions, ["openai_image", "edit", "read"])
    assert.equal(sessionID, f.call.sessionID)
    return [{ id: "msg_photos", type: "user", text: "Edit", time: { created: 0 }, files: [
      { data: jpeg.toString("base64"), mime: "image/jpeg", source: { type: "inline" } },
      { data: png.toString("base64"), mime: "image/png", source: { type: "uri", uri: "file:///must-not-read.png" } },
    ] }]
  }
  f.fetch(async () => imageResponse(png, 2))
  const references = ["attachment:msg_photos:2", "attachment:msg_photos:1"]
  const result = await f.run({ ...defaultInput, n: 2, reference_images: references, mask: references[0] })
  assert.equal(contextReads, 1)
  assert.equal(f.requests.length, 1)
  assert.equal(f.credentialReads, 0)
  assert.deepEqual(f.actions, ["openai_image", "edit", "read", "read", "read"])
  assert.deepEqual(f.permissions.slice(2).map(p => p.resources), [[references[0]], [references[1]], [references[0]]])
  const { url, body } = f.requests[0]!
  assert.match(url, /\/images\/edits$/)
  assert.ok(body instanceof FormData)
  const images = body.getAll("image[]")
  assert.equal(images.length, 2)
  assert.deepEqual(await fileBytes(images[0]), png)
  assert.deepEqual(await fileBytes(images[1]), jpeg)
  assert.deepEqual(await fileBytes(body.get("mask")), png)
  assert.equal(body.get("n"), "2")
  assert.equal((result.metadata?.output_paths as string[]).length, 2)
})

for (const action of ["read", "edit"]) {
  test(`an absolute ${action} deny on an in-tree directory alias blocks dispatch`, async t => {
    const f = await apiTool(t)
    const folder = join(f.directory, "files")
    const alias = join(f.directory, "alias")
    await mkdir(folder)
    try { await symlink(folder, alias, process.platform === "win32" ? "junction" : "dir") }
    catch (error) {
      if (!["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error
      return t.skip("Directory link creation unavailable")
    }

    const path = join(folder, "image.png")
    if (action === "read") await writeFile(path, png)
    const requested = join(alias, "image.png").replaceAll("\\", "/")
    const denial = new Error(`${action} denied`)
    f.permission(async input => {
      if (input.action === action && input.resources.includes(requested)) throw denial
    })
    const input = action === "read" ? { reference_images: ["alias/image.png"] } : { output_path: "alias/image.png" }
    await assert.rejects(f.run({ ...defaultInput, ...input }), error => error === denial)
    assert.equal(f.requests.length, 0)
    assert.deepEqual(f.permissions.at(-1)?.save, [path.replaceAll("\\", "/")])
    await assert.rejects(lstat(action === "read" ? join(f.directory, defaultInput.output_path) : path), { code: "ENOENT" })
  })
}

test("reference ancestors are revalidated after permission approval before uploading", async t => {
  const f = await apiTool(t)
  const outside = await tempDirectory(t)
  await mkdir(join(f.directory, "refs"))
  await writeFile(join(f.directory, "refs", "image.png"), png)
  await writeFile(join(outside, "image.png"), png)
  let unsupported = false
  f.permission(async input => {
    if (input.action !== "edit") return
    await rename(join(f.directory, "refs"), join(f.directory, "original-refs"))
    try { await symlink(outside, join(f.directory, "refs"), process.platform === "win32" ? "junction" : "dir") }
    catch (error) {
      if (!["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error
      unsupported = true
    }
  })
  await assert.rejects(f.run({ ...defaultInput, reference_images: ["refs/image.png"] }))
  assert.equal(f.requests.length, 0)
  if (unsupported) t.skip("Directory link creation unavailable")
})

test("reported settings and request usage stay distinct from requested settings", async t => {
  const f = await apiTool(t)
  f.fetch(async () => Response.json({
    data: [{ b64_json: png.toString("base64") }], size: "1024x1024", quality: "high", output_format: "png",
    usage: { input_tokens: 9, output_tokens: 20, total_tokens: 29, secret: key }, model: key,
  }))
  const result = await f.run()
  assert.equal(result.metadata?.size, "3840x2160")
  assert.deepEqual(result.metadata?.reported, { size: "1024x1024", quality: "high", output_format: "png" })
  assert.deepEqual(result.metadata?.usage, { input_tokens: 9, output_tokens: 20, total_tokens: 29 })
  assert.equal(JSON.stringify(result).includes(key), false)
})

test("HTTPS references and masks are downloaded without API credentials and uploaded as multipart bytes", async t => {
  const f = await apiTool(t)
  const sources = ["https://images.example.com/reference.png", "https://images.example.com/mask.png"]
  const downloads: string[] = []
  t.mock.method(dns, "lookup", async () => [{ address: "93.184.215.14", family: 4 }])
  t.mock.method(https, "request", (url: URL, options: RequestOptions, callback: (response: IncomingMessage) => void) => {
    downloads.push(url.href)
    assert.equal(JSON.stringify(options).includes(key), false)
    assert.deepEqual(f.permissions.at(-1)?.resources, [url.href])
    assert.equal(f.permissions.at(-1)?.action, "webfetch")
    return Object.assign(new EventEmitter(), { end() {
      const response = Object.assign(new PassThrough(), { statusCode: 200, headers: {} })
      queueMicrotask(() => { callback(response as unknown as IncomingMessage); response.end(png) })
    } })
  })
  await f.run({ ...defaultInput, reference_images: [sources[0]], mask: sources[1] })
  assert.deepEqual(downloads, sources)
  assert.equal(f.requests.length, 1)
  const body = f.requests[0]!.body
  assert.ok(body instanceof FormData)
  for (const field of ["image[]", "mask"]) assert.deepEqual(await fileBytes(body.get(field)), png)
})

test("caller parameters override configured defaults and n images get distinct authorized paths", async t => {
  const defaults = { model: "gpt-image-2", quality: "high", size: "1024x1024", n: 1, background: "opaque" }
  const overrides = { model: "gpt-image-2.5-sunburst", quality: "max", size: "3840x2160", n: 3, background: "transparent" }
  const f = await apiTool(t, { defaults })
  const names = ["result.png", "result-2.png", "result-3.png"]
  const absolute = names.map(path => join(f.directory, path).replaceAll("\\", "/"))
  f.fetch(async () => {
    assert.deepEqual(f.permissions.at(-1)?.resources, names.flatMap((name, i) => [name, absolute[i]]))
    assert.deepEqual(f.permissions.at(-1)?.save, absolute)
    return imageResponse(png, 3)
  })
  const result = await f.run({ prompt: "Test", output_path: "result.png", ...overrides })
  assert.deepEqual(JSON.parse(String(f.requests[0]!.body)), { prompt: "Test", output_format: "png", ...overrides })
  for (const name of names) assert.deepEqual(await readFile(join(f.directory, name)), png)
  assert.ok(Array.isArray(result.content))
  assert.equal(result.content.filter(part => part.type === "file").length, 3)
  assert.equal(f.requests.length, 1)
})

for (const existing of ["result.png", "result-2.png", "result-3.png"]) {
  test(`all n outputs preflight before dispatch: ${existing}`, async t => {
    const f = await apiTool(t)
    await writeFile(join(f.directory, existing), "keep")
    await assert.rejects(f.run({ prompt: "Test", output_path: "result.png", n: 3 }), /already exists/)
    assert.equal(f.requests.length, 0)
    assert.deepEqual(f.permissions, [])
    assert.equal(await readFile(join(f.directory, existing), "utf8"), "keep")
  })
}

test("a relative deny on the second output blocks the whole API batch", async t => {
  const f = await apiTool(t)
  f.permission(async input => {
    if (input.action === "edit" && input.resources.includes("output/new-2.png")) throw new Error("second output denied")
  })
  await assert.rejects(f.run({ ...defaultInput, n: 2 }), /second output denied/)
  assert.equal(f.requests.length, 0)
  await assert.rejects(lstat(join(f.directory, "output")), { code: "ENOENT" })
})

test("a late collision on another batch member stops the entire request before billing", async t => {
  const f = await apiTool(t)
  t.mock.method(f.call, "progress", () => writeFile(join(f.directory, "result-2.png"), "user file"))
  await assert.rejects(f.run({ prompt: "Test", output_path: "result.png", n: 2 }), /already exists/)
  assert.equal(f.requests.length, 0)
  await assert.rejects(lstat(join(f.directory, "result.png")), { code: "ENOENT" })
})

for (const collision of [1, 2]) {
  test(`a collision after API submission reports the billing risk and preserves saved files (item ${collision})`, async t => {
    const f = await apiTool(t)
    const first = join(f.directory, "result.png")
    const second = join(f.directory, "result-2.png")
    const path = collision === 1 ? first : second
    f.fetch(async () => {
      await writeFile(path, "user file")
      return imageResponse(png, 2)
    })
    await assert.rejects(f.run({ prompt: "Test", output_path: "result.png", n: 2 }), (error: Error) => {
      assert.match(error.message, /do not automatically retry/i)
      assert.ok(error.message.includes(path))
      if (collision === 2) assert.ok(error.message.includes(first))
      return true
    })
    assert.equal(f.requests.length, 1)
    assert.equal(await readFile(path, "utf8"), "user file")
    if (collision === 2) assert.deepEqual(await readFile(first), png)
    else await assert.rejects(lstat(second), { code: "ENOENT" })
  })
}

for (const failure of [new Error("private-host-detail"), "private-host-detail"]) {
  test(`a mid-batch Location failure (${typeof failure}) protects host details and reports saved files`, async t => {
    const f = await apiTool(t)
    const first = join(f.directory, "result.png")
    const second = join(f.directory, "result-2.png")
    const getSession = f.ctx.session.get
    f.ctx.session.get = async (...args) => {
      if (await lstat(first).catch(() => undefined)) throw failure
      return getSession(...args)
    }
    f.fetch(async () => imageResponse(png, 2))
    await assert.rejects(f.run({ prompt: "Test", output_path: "result.png", n: 2 }), (error: Error) => {
      assert.match(error.message, /do not automatically retry/i)
      assert.ok(error.message.includes(first))
      assert.doesNotMatch(error.message, /private-host-detail/)
      return true
    })
    assert.equal(f.requests.length, 1)
    assert.deepEqual(await readFile(first), png)
    await assert.rejects(lstat(second), { code: "ENOENT" })
  })
}

test("overlapping API batches cannot both spend on the same destination; failures release all paths", async t => {
  const f = await apiTool(t)
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  f.fetch(async () => {
    started.resolve()
    if (f.requests.length === 1) await release.promise
    return new Response(null, { status: 400 })
  })
  const input = { prompt: "Test", output_path: "poster.png", n: 2 }
  const first = assert.rejects(f.run(input), /remote_rejected/)
  await started.promise
  try {
    await assert.rejects(f.run({ ...input, output_path: "./poster-2.png" }), /in progress/)
    assert.equal(f.requests.length, 1)
  } finally {
    release.resolve()
    await first
  }
  await assert.rejects(f.run(input), /remote_rejected/)
  assert.equal(f.requests.length, 2)
})

for (const [format, extension, bytes] of [["png", "png", png], ["jpeg", "jpg", jpeg], ["jpeg", "jpeg", jpeg], ["webp", "webp", webp]] as const) {
  test(`saves ${format} as .${extension} with matching attachment MIME`, async t => {
    const f = await apiTool(t, { defaults: { output_format: "png" } })
    f.fetch(async () => imageResponse(bytes))
    const result = await f.run({ prompt: "Test", output_path: `new.${extension}`, output_format: format })
    assert.equal(JSON.parse(String(f.requests[0]!.body)).output_format, format)
    assert.deepEqual(await readFile(join(f.directory, `new.${extension}`)), bytes)
    assert.ok(Array.isArray(result.content))
    assert.ok(result.content[1]?.type === "file")
    assert.equal(result.content[1].mime, `image/${format}`)
  })
}

for (const overlay of ["mask", "markup"] as const) for (const model of ["gpt-image-2.6-sunburst", "gpt-image-2.6-flare", "gpt-image-2.5-sunburst"]) {
  test(`${model}: ${overlay} and references use authorized multipart editing`, async t => {
    const f = await apiTool(t, { defaults: { model } })
    await writeFile(join(f.directory, "reference.jpg"), jpeg)
    await writeFile(join(f.directory, "overlay.png"), png)
    await f.run({ ...defaultInput, reference_images: ["reference.jpg"], [overlay]: "overlay.png" })
    assert.equal(f.credentialReads, 0)
    assert.deepEqual(f.actions, ["openai_image", "edit", "read", "read"])
    for (const [i, name] of ["reference.jpg", "overlay.png"].entries()) {
      const absolute = join(f.directory, name).replaceAll("\\", "/")
      assert.deepEqual(f.permissions[i + 2]?.resources, [name, absolute])
      assert.deepEqual(f.permissions[i + 2]?.save, [absolute])
    }
    const { url, body } = f.requests[0]!
    assert.equal(url, "https://api.openai.com/v1/images/edits")
    assert.ok(body instanceof FormData)
    const layer = body.get(overlay)
    assert.ok(layer instanceof File)
    assert.equal(layer.type, "image/png")
    assert.deepEqual(await fileBytes(layer), png)
    assert.deepEqual(await fileBytes(body.get("image[]")), jpeg)
    assert.equal(body.has(overlay === "mask" ? "markup" : "mask"), false)
    assert.equal(body.get("model"), model)
    assert.equal(body.has("stream"), false)
  })
}

test("sixteen references are individually approved and uploaded in the requested order", async t => {
  const f = await apiTool(t)
  const references = Array.from({ length: 16 }, (_, index) => {
    // A one-byte JPEG comment makes each image distinct without changing its pixels.
    const comment = Buffer.from([0xff, 0xfe, 0, 3, index])
    const bytes = Buffer.concat([jpeg.subarray(0, 2), comment, jpeg.subarray(2)])
    return { name: `ref-${16 - index}.jpg`, bytes }
  })
  for (const { name } of references) await writeFile(join(f.directory, name), "not approved yet")
  f.permission(async ({ action, resources, save }) => {
    if (action !== "read") return
    const reference = references.find(({ name }) => resources.includes(name))
    assert.ok(reference)
    const path = join(f.directory, reference.name)
    const absolute = path.replaceAll("\\", "/")
    assert.deepEqual(resources, [reference.name, absolute])
    assert.deepEqual(save, [absolute])
    await writeFile(path, reference.bytes)
  })

  await f.run({ ...defaultInput, reference_images: references.map(({ name }) => name) })
  assert.deepEqual(f.actions, ["openai_image", "edit", ...Array(16).fill("read")])
  assert.equal(f.requests.length, 1)
  const body = f.requests[0]!.body
  assert.ok(body instanceof FormData)
  const files = body.getAll("image[]")
  assert.equal(files.length, references.length)
  for (const [index, reference] of references.entries()) {
    const file = files[index]
    assert.ok(file instanceof File)
    assert.equal(file.name, reference.name)
    assert.equal(file.type, "image/jpeg")
    assert.deepEqual(await fileBytes(file), reference.bytes)
  }
})

for (const extra of [
  { apiKey: key }, { defaultMode: "chatgpt" }, { mode: "chatgpt" }, { enabledByDefault: true },
  { endpoint: "https://example.invalid" }, { baseURL: "https://example.invalid" },
  { stream: true }, { n: 0 }, { n: 1.5 }, { n: null }, { size: null }, { quality: "wrong" }, { output_format: "gif" },
  { mask: "mask.png" }, { markup: "markup.png" },
  { reference_images: ["ref.png"], mask: "mask.png", markup: "markup.png" },
]) {
  test(`invalid/forbidden caller fields fail before permissions: ${JSON.stringify(extra).replaceAll(key, "[fake-key]")}`, async t => {
    const f = await apiTool(t)
    await assert.rejects(f.run({ ...defaultInput, ...extra }), (error: Error) => {
      assert.equal(error.message.includes(key), false)
      return true
    })
    assert.deepEqual(f.permissions, [])
    assert.equal(f.requests.length, 0)
  })
}

test("output extension must match format before authorization or dispatch", async t => {
  const f = await apiTool(t)
  await assert.rejects(f.run({ ...defaultInput, output_format: "webp" }), /must end in \.webp/)
  assert.equal(f.requests.length, 0)
  assert.deepEqual(f.permissions, [])
})

for (const [defaults, overrides, size] of [
  [{}, { orientation: "vertical" }, "2160x3840"],
  [{ size: "1536x1024" }, { orientation: "vertical" }, "1024x1536"],
  [{ orientation: "vertical" }, { size: "1536x1024" }, "1536x1024"],
  [{ size: "1536x1024", orientation: "vertical" }, {}, "1024x1536"],
  [{}, { orientation: "square" }, "2160x2160"],
] as const) {
  test(`orientation resolves the effective size ${size} without sending orientation (${JSON.stringify([defaults, overrides])})`, async t => {
    const f = await apiTool(t, { defaults })
    const result = await f.run({ ...defaultInput, ...overrides })
    const request = JSON.parse(String(f.requests[0]!.body))
    assert.equal(request.size, size)
    assert.equal(Object.hasOwn(request, "orientation"), false)
    assert.equal(f.permissions[0]?.metadata?.size, size)
    assert.equal(result.metadata?.size, size)
  })
}

for (const [field, length] of [["reference_images", 50_000_000], ["mask", 4_000_000]] as const) {
  test(`${field} rejects the byte limit before network`, async t => {
    const f = await apiTool(t)
    await writeFile(join(f.directory, "reference.png"), png)
    const handle = await open(join(f.directory, "large.png"), "wx")
    await handle.truncate(length)
    await handle.close()
    const inputs = field === "mask" ? { reference_images: ["reference.png"], mask: "large.png" } : { reference_images: ["large.png"] }
    await assert.rejects(f.run({ ...defaultInput, ...inputs }), /limit/)
    assert.equal(f.requests.length, 0)
  })
}

for (const overlay of ["mask", "markup"]) {
  test(`${overlay} must have PNG bytes even with a .png filename`, async t => {
    const f = await apiTool(t)
    await writeFile(join(f.directory, "reference.png"), png)
    await writeFile(join(f.directory, "overlay.png"), jpeg)
    await assert.rejects(f.run({ ...defaultInput, reference_images: ["reference.png"], [overlay]: "overlay.png" }), /PNG/)
    assert.equal(f.requests.length, 0)
  })
}

for (const failure of ["network", "response"] as const) {
  test(`${failure} failure cannot expose the configured key and never retries`, async t => {
    const f = await apiTool(t)
    f.fetch(async () => {
      if (failure === "network") throw new Error(`private detail ${key}`)
      return Response.json({ error: { message: `private detail ${key}` } }, { status: 401 })
    })
    await assert.rejects(f.run(), (error: Error) => {
      assert.equal(error.message.includes(key), false)
      return true
    })
    assert.equal(f.requests.length, 1)
    assert.equal(JSON.stringify(f.updates).includes(key), false)
    await assert.rejects(lstat(join(f.directory, "output")), { code: "ENOENT" })
  })
}
