import assert from "node:assert/strict"
import { test } from "node:test"
import { attachmentManifest, parseAttachment, readAttachment, type AttachmentMessages } from "../src/attachments.ts"
import { SessionMedia } from "../src/session-media.ts"
import { createImageSessions } from "../src/session-mode.ts"
import { PNG } from "./fixtures/image-transport.ts"

const sessionID = "ses_photo"
const messageID = "msg_photo"
const mime = "image/png"
const data = PNG.toString("base64")
const upload = { data, mime, source: { type: "inline" as const }, name: "private.png" }
const placeholder = {
  ...upload, mime: "text/plain", data: Buffer.from("[media unavailable: private.png (image/png)]").toString("base64"),
}
const user = { type: "user" as const, id: messageID, time: { created: 0 }, text: "", files: [placeholder] }
const image = { messageID, image: 1, mime, data }
const handle = parseAttachment("attachment:msg_photo:1")!
const read = (messages: AttachmentMessages) => readAttachment(handle, messages, PNG.length)

test("blob placeholders require normalized inbox bytes, a matching visible image and a still-active slot", () => {
  const media = new SessionMedia()
  const context = [user]
  assert.throws(() => read(media.restore(sessionID, context, [image])))
  media.remember(sessionID, messageID, [upload])
  assert.throws(() => read(media.restore(sessionID, context)))
  for (const change of [{ messageID: "msg_other" }, { mime: "image/jpeg" }, { data: "AAAA" }]) {
    assert.throws(() => read(media.restore(sessionID, context, [{ ...image, ...change }])))
  }
  const matched = media.restore(sessionID, context, [image])
  assert.match(attachmentManifest(matched, [image]), /attachment:msg_photo:1/)
  assert.deepEqual(read(media.restore(sessionID, context)).bytes, PNG)
  assert.deepEqual(context[0]?.files, [placeholder])
  assert.throws(() => read(media.restore("ses_other", context, [image])))
  assert.throws(() => read(media.restore(sessionID, [])), /unavailable/)
  assert.throws(() => read(media.restore(sessionID, [{ ...user, files: [{ ...placeholder, data: "AAAA" }] }])))
  assert.throws(() => read(media.restore(sessionID, context, [])))
  assert.throws(() => read(media.restore(sessionID, context)))
})

test("normal attachments need no cache; idle drops temporary bytes, deletion and eviction also drop slot digests", () => {
  const media = new SessionMedia()
  const context = [user]
  const inline = [{ ...user, files: [upload] }]
  const bind = () => read(media.restore(sessionID, context, [image]))
  media.remember(sessionID, messageID, [upload])
  assert.equal(media.restore(sessionID, inline, [image]), inline)
  assert.deepEqual(bind().bytes, PNG)
  media.release(sessionID)
  assert.throws(() => read(media.restore(sessionID, context)))
  assert.deepEqual(bind().bytes, PNG)
  media.release(sessionID, true)
  assert.throws(bind)
  media.remember(sessionID, messageID, [upload])
  media.remember(sessionID, "msg_many", Array(256).fill(upload))
  assert.throws(bind)
})

test("only events from the active Location affect session modes, inbox images and shutdown", async () => {
  const sessions = createImageSessions("off")
  const location = { directory: "/one" }
  const inbox = {
    type: "session.inbox.enqueued", location,
    data: { sessionID, inboxID: messageID, item: { type: "user", payload: { files: [upload] } } },
  }
  const bind = () => read(sessions.media.restore(sessionID, [user], [image]))
  const results: string[] = []
  async function* subscribe() {
    yield inbox
    assert.throws(bind)
    sessions.setMode(sessionID, "api")
    yield { ...inbox, location: { directory: "/two" } }
    assert.throws(bind)
    yield inbox
    assert.deepEqual(bind().bytes, PNG)
    yield { type: "session.idle", location, data: { sessionID } }
    assert.throws(() => read(sessions.media.restore(sessionID, [user])))
    yield { type: "location.shutdown", location: { ...location, workspaceID: "other" } }
    results.push(sessions.modeOf(sessionID))
    yield { type: "session.deleted", location, data: { sessionID } }
    assert.throws(bind)
    results.push(sessions.modeOf(sessionID))
    yield { type: "location.shutdown", location }
    results.push("unexpected event after shutdown")
  }
  await sessions.watch({ location, event: { subscribe } } as unknown as Parameters<typeof sessions.watch>[0])
  assert.deepEqual(results, ["api", "off"])
  assert.ok(sessions.signal.aborted)
})
