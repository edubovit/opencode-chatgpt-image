import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { imageType } from "./files.ts"

export type AttachmentMessages = Awaited<ReturnType<Plugin.Context["session"]["context"]>>
export const referenceAdvice = "Seeing a photo in chat does not upload it. Copy exact attachment: handles listed under reference_images; never guess paths, pass [Image N] labels or copy base64. In the prompt, describe each image's role in reference_images order (image 1, image 2, etc.), what to preserve (identity, composition, colors) and what to change. Put the edit target first. For revisions use the latest accepted PNG/JPEG/WebP path first; add original identity, product or style references only as needed. Specify the small change and preserve other details. Do not silently omit references or exceed the limit; ask to reattach missing images."

const supported = ["image/png", "image/jpeg", "image/webp"]
type RequestImage = { messageID: string; image: number; mime: string; data: string }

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
      if (part.type !== "media" || !part.media.mediaType.startsWith("image/")) continue
      image++
      if (!supported.includes(part.media.mediaType)) continue
      const inline = part.media.inline()
      if (inline) images.push({ messageID: message.id, image, mime: inline.mime, data: inline.base64 })
    }
  }
  return images
}

export function attachmentManifest(messages: AttachmentMessages, images: RequestImage[]): string {
  // OpenCode can deduplicate mentioned media or an earlier hook can remove it. Only stored files have stable slots.
  const users = new Map(messages.filter(message => message.type === "user").map(message => [message.id, message]))
  const entries = new Map<string, { handle: string; image: number; mime: string }>()
  for (const { messageID, image, data, mime } of images) {
    const files = users.get(messageID)?.files
    if (!files) continue
    const index = files.findIndex((file, i) => file.mime === mime && file.data === data && !entries.has(`attachment:${messageID}:${i + 1}`))
    if (index < 0) continue
    const handle = `attachment:${messageID}:${index + 1}`
    entries.set(handle, { handle, image, mime })
  }
  return `Available session images (oldest to newest; image numbers are within each source message, not upload order${entries.size > 32 ? "; only newest 32 shown" : ""}): ${JSON.stringify([...entries.values()].slice(-32))}.`
}

export function readAttachment(reference: NonNullable<ReturnType<typeof parseAttachment>>, messages: AttachmentMessages, limit: number) {
  const message = messages.find(message => message.id === reference.messageID)
  const file = message?.type === "user" ? message.files?.[reference.index] : undefined
  if (!file) throw new Error("Attachment is unavailable in this session's active context. Ask the user to reattach it; no image request was made.")
  if (!supported.includes(file.mime) || typeof file.data !== "string") {
    throw new Error("Attachment must contain PNG, JPEG, or WebP image data.")
  }
  if (file.data.length > Math.ceil(limit / 3) * 4) throw new Error("Attachment exceeds the reference image byte limit.")
  if (!file.data.length || file.data.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(file.data)) throw new Error("Attachment contains invalid image data.")
  const bytes = Buffer.from(file.data, "base64")
  if (bytes.length > limit) throw new Error("Attachment exceeds the reference image byte limit.")
  if (bytes.toString("base64") !== file.data) throw new Error("Attachment contains invalid image data.")
  const mime = imageType(bytes)
  if (!mime || mime !== file.mime) throw new Error("Attachment image content does not match its supported MIME type.")
  return { bytes, mime, name: `attachment-${reference.index + 1}.${mime.slice(6)}` }
}
