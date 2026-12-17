import { createHash } from "node:crypto"
import { attachmentTypes, type AttachmentMessages, type RequestImage } from "./attachments.ts"

type Upload = { sessionID: string; mime: string; digest: string; visible?: string }
type Files = Extract<AttachmentMessages[number], { type: "user" }>["files"]
const digest = (data: string) => createHash("sha256").update(data).digest("hex")
const maxSlots = 256
const maxVisible = 4 * Math.ceil(200 * 1024 * 1024 / 3) // API upload budget, expressed in base64 characters

// With media_blob, the Promise plugin's context can return placeholders even though the
// model received the images. Bind the normalized inbox slots to the actual request bytes.
export class SessionMedia {
  private readonly uploads = new Map<string, Upload>()

  clear() {
    this.uploads.clear()
  }

  remember(sessionID: string, messageID: string, files: Files) {
    files?.forEach(({ mime, data }, index) => {
      if (!attachmentTypes.includes(mime) || data.length > 4 * Math.ceil(50_000_000 / 3)) return
      this.uploads.set(`${sessionID}:${messageID}:${index}`, { sessionID, mime, digest: digest(data) })
      if (this.uploads.size > maxSlots) this.uploads.delete(this.uploads.keys().next().value!)
    })
  }

  release(sessionID: string, forget = false) {
    for (const [key, upload] of this.uploads) {
      if (upload.sessionID !== sessionID) continue
      if (forget) this.uploads.delete(key)
      else delete upload.visible
    }
  }

  restore(sessionID: string, messages: AttachmentMessages, images?: RequestImage[]): AttachmentMessages {
    if (!this.uploads.size) return messages
    if (images) this.release(sessionID)
    // Most contexts already have the bytes. Do no hashing or copying for those.
    const missing = messages.flatMap(message => {
      if (message.type !== "user" || !message.files) return []
      return message.files.flatMap((file, index) => {
        if (file.mime !== "text/plain") return []
        const upload = this.uploads.get(`${sessionID}:${message.id}:${index}`)
        if (!upload) return []
        const { mime } = upload
        const label = file.name === undefined ? mime : `${file.name} (${mime})`
        if (file.data !== Buffer.from(`[media unavailable: ${label}]`).toString("base64")) return []
        return [{ message, index, upload }]
      })
    })
    if (!missing.length) return messages
    const visible = images && new Map(images.map(image => [`${image.messageID}:${image.mime}:${digest(image.data)}`, image.data]))
    let remaining = maxVisible
    for (const upload of this.uploads.values()) remaining -= upload.visible?.length ?? 0
    const restored = new Map<string, NonNullable<Files>>()
    for (const { message, index, upload } of missing.reverse()) {
      const { mime } = upload
      if (visible) {
        const data = visible.get(`${message.id}:${mime}:${upload.digest}`)
        if (!data || data.length > remaining) continue
        upload.visible = data
        remaining -= data.length
      }
      if (!upload.visible) continue
      const files = restored.get(message.id) ?? [...message.files!]
      files[index] = { ...files[index]!, mime, data: upload.visible }
      restored.set(message.id, files)
    }
    return messages.map(message => restored.has(message.id) ? { ...message, files: restored.get(message.id) } : message)
  }
}
