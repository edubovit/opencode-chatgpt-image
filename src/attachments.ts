import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { referenceMime } from "./raster.ts"
import { canonicalBase64Size } from "./base64.ts"

export type AttachmentMessages = Awaited<ReturnType<Plugin.Context["session"]["context"]>>
export const attachmentTypes = ["image/png", "image/jpeg", "image/webp"]
const manifestLimit = 32
export type RequestImage = { messageID: string; image: number; mime: string; data: string }

export function parseAttachment(source: string) {
  if (!/^attachment:/i.test(source)) return undefined
  const match = /^attachment:(msg_[A-Za-z0-9_-]{1,128}):([1-9][0-9]{0,5})$/.exec(source)
  if (!match) throw new Error("Invalid attachment handle. Copy an exact handle from Available session images.")
  return { kind: "attachment" as const, handle: source, messageID: match[1]!, index: Number(match[2]) - 1 }
}

export function requestImages(messages: SessionContext["messages"]): RequestImage[] {
  const images: RequestImage[] = []
  for (const message of messages) {
    if (message.role !== "user" || !message.id || !/^msg_[A-Za-z0-9_-]{1,128}$/.test(message.id)) continue
    let image = 0
    for (const part of message.content) {
      if (part.type !== "media") continue
      const mime = part.media.mediaType.toLowerCase()
      if (!mime.startsWith("image/")) continue
      image++
      if (!attachmentTypes.includes(mime)) continue
      const inline = part.media.inline()
      if (inline) images.push({ messageID: message.id, image, mime, data: inline.base64 })
    }
  }
  return images
}

export function attachmentManifest(messages: AttachmentMessages, images: RequestImage[]): string {
  // Match only visible media, in request order. Keep the large base64 strings as
  // map keys without concatenating them or repeatedly scanning duplicate slots.
  const slots = new Map<string, Map<string, number[]>>()
  for (const { messageID, mime } of images) {
    const key = `${messageID}:${mime}`
    if (!slots.has(key)) slots.set(key, new Map())
  }
  for (const message of messages) {
    if (message.type !== "user" || !message.files) continue
    // Popping in request order then consumes the first unused stored slot.
    for (let i = message.files.length - 1; i >= 0; i--) {
      const { mime, data } = message.files[i]!
      const byData = slots.get(`${message.id}:${mime}`)
      if (!byData) continue
      const matching = byData.get(data)
      if (matching) matching.push(i + 1)
      else byData.set(data, [i + 1])
    }
  }
  const entries: { handle: string; image: number; mime: string }[] = []
  let truncated = false
  for (const { messageID, image, data, mime } of images) {
    const slot = slots.get(`${messageID}:${mime}`)?.get(data)?.pop()
    if (slot === undefined) continue
    if (entries.length === manifestLimit) {
      entries.shift()
      truncated = true
    }
    entries.push({ handle: `attachment:${messageID}:${slot}`, image, mime })
  }
  const note = truncated ? `; only newest ${manifestLimit} shown` : ""
  return `Available session images (oldest to newest; image numbers are within each source message, not upload order${note}): ${JSON.stringify(entries)}.`
}

export function readAttachment(reference: NonNullable<ReturnType<typeof parseAttachment>>, messages: AttachmentMessages, limit: number) {
  const message = messages.find(message => message.id === reference.messageID)
  const file = message?.type === "user" ? message.files?.[reference.index] : undefined
  if (!file) throw new Error("Attachment is unavailable in this session's active context. Ask the user to reattach it; no image request was made.")
  if (!attachmentTypes.includes(file.mime) || typeof file.data !== "string") {
    throw new Error("Attachment must contain PNG, JPEG, or WebP image data.")
  }
  if (file.data.length > Math.ceil(limit / 3) * 4) throw new Error("Attachment exceeds the reference image byte limit.")
  const size = canonicalBase64Size(file.data)
  if (size === undefined) throw new Error("Attachment contains invalid image data.")
  if (size > limit) throw new Error("Attachment exceeds the reference image byte limit.")
  const bytes = Buffer.from(file.data, "base64")
  const mime = referenceMime(bytes)
  if (!mime || mime !== file.mime) throw new Error("Attachment image content does not match its supported MIME type.")
  return { bytes, mime, name: `attachment-${reference.index + 1}.${mime.slice(6)}` }
}
