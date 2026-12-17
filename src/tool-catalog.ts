import { isDeepStrictEqual } from "node:util"
import type { ToolEntry } from "@opencode/ai/effect"
import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import type { Info } from "@opencode/plugin/promise/tool"
import type { SessionMedia } from "./session-media.ts"
import { attachmentManifest, requestImages } from "./attachments.ts"
import { waitFor } from "./cancellation.ts"

export const nativeImageTools = ["generate_image", "experimental_image_generate"]
const imageTools = [...nativeImageTools, "chatgpt_image", "openai_image"]

// Host input repair drops unknown keys and some nulls on closed schemas.
// Register raw input for execution, but show the model the selected strict schema.
export const rawInput = { type: "object", additionalProperties: true }
type Session = Pick<Plugin.Context["session"], "hook" | "context">

function withoutImageTools(entries: readonly ToolEntry[], prefix = ""): readonly ToolEntry[] {
  const kept: ToolEntry[] = []
  for (const entry of entries) {
    const name = prefix + entry.name
    if (entry.type === "namespace") {
      const tools = withoutImageTools(entry.tools, `${name}_`)
      if (tools === entry.tools) kept.push(entry)
      else if (tools.length) kept.push({ ...entry, tools })
    } else if (!imageTools.includes(name)) kept.push(entry)
  }
  return kept.length === entries.length && kept.every((entry, i) => entry === entries[i]) ? entries : kept
}

function filterImageTools(event: SessionContext, selected?: string) {
  for (const name of imageTools) if (name !== selected) delete event.tools[name]
  // Later declarations can override the current schema, even through flattened namespaces.
  for (const [i, message] of event.messages.entries()) {
    if (message.role !== "system" || !message.tools?.add?.length) continue
    const changes = message.tools
    const add = withoutImageTools(changes.add)
    if (add === changes.add) continue
    // Drop both halves of a replacement, but respect a standalone removal.
    const replacesSelected = changes.add.some(entry => entry.type === "tool" && entry.name === selected)
    const remove = replacesSelected ? changes.remove.filter(name => name !== selected) : changes.remove
    event.messages[i] = { ...message, tools: { ...changes, add, remove } }
  }
}

type Catalog = { lifetime: AbortSignal; media: SessionMedia; select(sessionID: string): Info<Record<string, unknown>> | undefined }

async function addManifest(session: Session, event: SessionContext, field: { description: string }, { lifetime, media }: Catalog) {
  try {
    const images = requestImages(event.messages)
    if (!images.length) return media.release(event.sessionID)
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(5000)])
    const messages = await waitFor(signal, () => session.context({ sessionID: event.sessionID }, { signal }))
    signal.throwIfAborted()
    field.description += `\n${attachmentManifest(media.restore(event.sessionID, messages, images), images)}`
  } catch {
    media.release(event.sessionID)
    field.description += "\nSession attachment list unavailable. Do not guess attachment handles or silently omit requested references."
  }
}

export async function registerImageCatalog(session: Session, active?: Catalog) {
  for (const hook of ["context", "compaction", "generate"] as const) {
    await session.hook(hook, event => {
      const selected = active && !active.lifetime.aborted ? active.select(event.sessionID) : undefined
      filterImageTools(event, selected?.name)
      if (!active || !selected) return
      const definition = event.tools[selected.name]
      if (!definition || !isDeepStrictEqual(definition.input, rawInput)) return
      definition.input = structuredClone(selected.input)
      if (hook === "compaction") return
      // Keep session-specific handles beside the argument that accepts them.
      const fields = definition.input.properties as { reference_images: { description: string } }
      return addManifest(session, event, fields.reference_images, active)
    })
  }
}
