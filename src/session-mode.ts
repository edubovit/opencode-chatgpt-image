import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import type { Info } from "@opencode/plugin/promise/tool"
import { isImageMode, type ImageMode } from "./config.ts"
import { ImageToggleRpc } from "./toggle-rpc.ts"

type Context = {
  session: Pick<Plugin.Context["session"], "hook">
  command: Pick<Plugin.Context["command"], "transform">
  rpc: Pick<Plugin.Context["rpc"], "register">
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
  const imageNames = [tools.chatgpt.name, tools.api?.name ?? "openai_image"]
  const filter = (event: SessionContext) => {
    const mode = lifetime.aborted ? "off" : modeOf(event.sessionID)
    const selected = mode === "off" ? undefined : tools[mode]?.name
    const hidden = imageNames.filter(name => name !== selected || !Object.hasOwn(event.tools, name))
    for (const name of hidden) delete event.tools[name]
    for (const [i, message] of event.messages.entries()) {
      if (message.role !== "system" || !message.tools?.add?.length) continue
      const add = message.tools.add.filter(entry => entry.type === "namespace" || !hidden.includes(entry.name))
      if (add.length !== message.tools.add.length) event.messages[i] = { ...message, tools: { ...message.tools, add } }
    }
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
