import assert from "node:assert/strict"
import { test } from "node:test"
import { Media, Message } from "@opencode/ai/effect"
import { attachmentManifest, parseAttachment, readAttachment, requestImages, type AttachmentMessages } from "../src/attachments.ts"
import { prepareReference, readReference } from "../src/references.ts"

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64")
const file = { data: png.toString("base64"), mime: "image/png", source: { type: "inline" as const }, name: "private-name.png" }
const user: Extract<AttachmentMessages[number], { type: "user" }> = { id: "msg_photo", type: "user", text: "private prompt", time: { created: 0 }, files: [file, file] }
const messages: AttachmentMessages = [user]
const handle = "attachment:msg_photo:2"
const reference = parseAttachment(handle)!
const media = (data: string, mime = "image/png") => ({ type: "media" as const, media: Media.base64(data, mime) })

test("attachment handles use exact message and file slot, not unstable image labels", () => {
  assert.deepEqual(reference, { kind: "attachment", handle, messageID: "msg_photo", index: 1 })
  assert.equal(parseAttachment("source.png"), undefined)
  for (const value of ["attachment:msg_photo:0", "attachment:msg_photo:-1", "attachment:msg_photo:01", "attachment:msg_photo:2/../x", "Attachment:msg_photo:1", "attachment:other:1"]) assert.throws(() => parseAttachment(value))
  assert.deepEqual(readAttachment(reference, messages, png.length).bytes, png)
})

test("manifest contains bounded handles and message-local image numbers, never bytes/names/prompts", () => {
  const many: AttachmentMessages = Array.from({ length: 40 }, (_, i) => ({ ...messages[0]!, id: `msg_${i}` }))
  const images = requestImages(many.map(({ id }) => Message.make({ id, role: "user", content: [media(file.data), media(file.data)] })))
  const manifest = attachmentManifest(many, images)
  assert.equal((manifest.match(/"handle":/g) ?? []).length, 32)
  for (const secret of [file.data, file.name, "private prompt"]) assert.equal(manifest.includes(secret), false)
  assert.match(manifest, /only newest 32/)
  assert.match(manifest, /attachment:msg_39:2/)
})

test("non-image and unsupported slots do not renumber attachment handles", () => {
  const mixed: AttachmentMessages = [{ ...user, files: [{ ...file, mime: "text/plain" }, { ...file, mime: "image/gif" }, file] }]
  const images = requestImages([Message.make({ id: user.id, role: "user", content: [media(file.data, "image/gif"), media(file.data)] })])
  assert.match(attachmentManifest(mixed, images), /"handle":"attachment:msg_photo:3","image":2/)
  assert.throws(() => readAttachment(parseAttachment("attachment:msg_photo:2")!, mixed, 1000), /PNG/)
})

test("reordered duplicates consume stored slots once, then keep the newest 32 matches", () => {
  const repeated = Array.from({ length: 512 }, () => file)
  const other = { ...file, mime: "image/jpeg" }
  const stored: AttachmentMessages = [{ ...user, files: [other, ...repeated] }]
  const parts = [...repeated, file, other, other].map(({ data, mime }) => media(data, mime))
  const images = requestImages([Message.make({ id: user.id, role: "user", content: parts })])
  const manifest = attachmentManifest(stored, images)
  const handles = [...manifest.matchAll(/attachment:msg_photo:(\d+)/g)].map(match => Number(match[1]))
  assert.deepEqual(handles, [...Array.from({ length: 31 }, (_, i) => 483 + i), 1])
  assert.match(manifest, /"image":514,"mime":"image\/jpeg"/)
})

test("byte-backed inline media matches the stored base64 without reading a remote asset", () => {
  const images = requestImages([Message.make({ id: user.id, role: "user", content: [
    { type: "media", media: Media.from({ type: "url", mediaType: "image/png", url: "https://example.invalid/photo.png" }) },
    { type: "media", media: Media.bytes(png, "image/png") },
  ] })])
  assert.equal(images.length, 1)
  assert.match(attachmentManifest(messages, images), /"handle":"attachment:msg_photo:1","image":2/)
})

test("the asset media type matches the stored MIME even when the inline source uses mixed case", () => {
  const images = requestImages([Message.make({ id: user.id, role: "user", content: [media(file.data, "Image/PNG")] })])
  assert.deepEqual(images, [{ messageID: user.id, image: 1, mime: "image/png", data: file.data }])
  assert.match(attachmentManifest(messages, images), /attachment:msg_photo:1/)
})

test("discovery matches the request's surviving bytes to their stored message and slot after deduplication or redaction", () => {
  const stored: AttachmentMessages = [
    { ...user, files: [file, file, { ...file, data: "other" }, { ...file, data: "removed" }] },
    { ...user, id: "msg_hidden" },
  ]
  const images = requestImages([
    Message.make({ role: "user", id: user.id, content: [media(file.data), media("other"), media("replacement")] }),
    Message.make({ role: "user", id: "msg_inserted", content: [media(file.data)] }),
  ])
  const manifest = attachmentManifest(stored, images)
  assert.match(manifest, /"handle":"attachment:msg_photo:1","image":1/)
  assert.match(manifest, /"handle":"attachment:msg_photo:3","image":2/)
  assert.doesNotMatch(manifest, /msg_photo:[24]|msg_hidden|msg_inserted|replacement|removed/)
})

test("missing, other-session, removed and out-of-range references fail without substitutes", () => {
  for (const source of [[], [{ ...messages[0]!, id: "msg_other" }]] as AttachmentMessages[]) assert.throws(() => readAttachment(reference, source, 1000), /unavailable/)
  assert.throws(() => readAttachment(parseAttachment("attachment:msg_photo:3")!, messages, 1000), /unavailable/)
})

test("attachment validation enforces bytes, base64 and detected MIME", () => {
  assert.throws(() => readAttachment(reference, messages, png.length - 1), /byte limit/)
  for (const changed of [{ data: "!!!!" }, { data: "AB==" }, { data: "" }, { mime: "image/jpeg" }, { data: "a".repeat(1000) }]) {
    const altered: AttachmentMessages = [{ ...user, files: [file, { ...file, ...changed }] }]
    assert.throws(() => readAttachment(reference, altered, 500))
  }
})

test("rejects a noncanonical padded spelling of an otherwise valid PNG", () => {
  const data = file.data.slice(0, -2) + "J="
  assert.deepEqual(Buffer.from(data, "base64"), png)
  assert.throws(() => readAttachment(reference, [{ ...user, files: [file, { ...file, data }] }], png.length), /invalid image data/)
})

test("attachment read uses read approval, never filesystem or source URI", async () => {
  const ref = await prepareReference("nonexistent-directory", handle, false)
  const actions: string[] = []
  const result = await readReference(ref, new AbortController().signal, 1000, async (action, resources) => {
    actions.push(action); assert.deepEqual(resources, [handle])
  }, async () => { assert.deepEqual(actions, ["read"]); return [{ ...messages[0]!, files: [file, { ...file, source: { type: "uri", uri: "https://127.0.0.1/private" } }] }] })
  assert.deepEqual(result.bytes, png)
  assert.equal(result.name, "attachment-2.png")
})

test("denial identity is preserved before loading; host failures are redacted", async () => {
  const denial = new Error("declined")
  let loaded = false
  await assert.rejects(readReference(reference, new AbortController().signal, 1000, async () => { throw denial }, async () => { loaded = true; return messages }), error => error === denial)
  assert.equal(loaded, false)
  await assert.rejects(readReference(reference, new AbortController().signal, 1000, async () => {}, async () => { throw new Error("secret-host-data") }), error => error instanceof Error && !error.message.includes("secret-host-data"))
})

test("cancellation stops waiting for attachment hydration", async () => {
  const controller = new AbortController()
  const result = readReference(reference, controller.signal, 1000, async () => {}, () => new Promise(() => {}))
  await new Promise(resolve => setImmediate(resolve))
  controller.abort()
  await assert.rejects(result, { name: "AbortError" })
})
