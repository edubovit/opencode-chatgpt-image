import type { Plugin } from "@opencode/plugin"
import type { ToolEntry } from "@opencode/ai/effect"
import type { SessionContext } from "@opencode/plugin/promise/session"
import type { Info } from "@opencode/plugin/promise/tool"
import { isImageMode, type ImageMode } from "./config.ts"
import { ImageToggleRpc } from "./toggle-rpc.ts"

type Context = {
  session: Pick<Plugin.Context["session"], "hook">
  command: Pick<Plugin.Context["command"], "transform">
  rpc: Pick<Plugin.Context["rpc"], "register">
}

export const nativeImageTools = ["generate_image", "experimental_image_generate"]
const imageTools = [...nativeImageTools, "chatgpt_image", "openai_image"]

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

export function filterImageTools(event: SessionContext, selected?: string) {
  for (const name of imageTools) if (name !== selected) delete event.tools[name]
  // Only the current request's schema may declare an image tool. Later additions can replace it by name.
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

export async function withSessionModes(
  ctx: Context,
  tools: { chatgpt: Info; api?: Info },
  defaultMode: ImageMode,
  lifetime: AbortSignal,
): Promise<Info[]> {
  const sessions = new Map<string, ImageMode>()
  const modeOf = (sessionID: string) => sessions.get(sessionID) ?? defaultMode
  const active = () => {
    if (lifetime.aborted) throw new DOMException("Image plugin unloaded; operation cancelled.", "AbortError")
  }
  lifetime.addEventListener("abort", () => sessions.clear(), { once: true })
  const status = await ctx.rpc.register(ImageToggleRpc, {})
  const filter = (event: SessionContext) => {
    const mode = lifetime.aborted ? "off" : modeOf(event.sessionID)
    filterImageTools(event, mode === "off" ? undefined : tools[mode]?.name)
  }
  for (const hook of ["context", "compaction", "generate"] as const) {
    await ctx.session.hook(hook, filter)
  }
  await ctx.command.transform(editor => editor.add({
    name: "images",
    description: `Select image generation for this session: /images chatgpt (subscription), api (paid API), off, or status. Default: ${defaultMode}.`,
    async execute({ sessionID, prompt }) {
      active()
      const action = prompt.text.trim().toLowerCase() || "status"
      if ((!isImageMode(action) && action !== "status") || prompt.files?.length || prompt.agents?.length || prompt.skills?.length) {
        throw new Error("Use /images chatgpt, /images api, /images off, or /images status without attachments.")
      }
      if (action === "api" && !tools.api) {
        throw new Error("API mode requires a usable plugin apiKey. The session's image mode was not changed.")
      }
      if (action === defaultMode) sessions.delete(sessionID)
      else if (action !== "status") sessions.set(sessionID, action)
      await status.events.emit("status", { sessionID, mode: modeOf(sessionID), defaultMode })
    },
  }))
  const guard = (mode: Exclude<ImageMode, "off">, tool: Info): Info => ({
    ...tool,
    async execute(input, call) {
      active()
      const current = modeOf(call.sessionID)
      if (mode !== current) throw new Error(`${tool.name} is unavailable in session image mode "${current}". No image request was submitted.`)
      return tool.execute(input, call)
    },
  })
  const guarded = [guard("chatgpt", tools.chatgpt)]
  if (tools.api) guarded.push(guard("api", tools.api))
  return guarded
}
