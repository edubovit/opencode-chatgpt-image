import type { Plugin } from "@opencode/plugin"
import type { Info } from "@opencode/plugin/promise/tool"
import { isImageMode, type ImageMode } from "./config.ts"
import { ImageToggleRpc } from "./toggle-rpc.ts"
import { registerImageCatalog } from "./tool-catalog.ts"
import { SessionMedia } from "./session-media.ts"

type Context = {
  session: Pick<Plugin.Context["session"], "hook" | "context">
  command: Pick<Plugin.Context["command"], "transform">
  rpc: Pick<Plugin.Context["rpc"], "register">
}

export function createImageSessions(defaultMode: ImageMode) {
  const overrides = new Map<string, ImageMode>()
  const media = new SessionMedia()
  const lifetime = new AbortController()
  const modeOf = (sessionID: string) => overrides.get(sessionID) ?? defaultMode
  function setMode(sessionID: string, mode: ImageMode) {
    if (mode === defaultMode) overrides.delete(sessionID)
    else overrides.set(sessionID, mode)
  }
  function dispose() {
    lifetime.abort()
    overrides.clear()
    media.clear()
  }
  async function watch({ location, event }: Pick<Plugin.Context, "location" | "event">) {
    try {
      for await (const item of event.subscribe({
        types: ["location.shutdown", "session.inbox.enqueued", "session.idle", "session.deleted"],
        signal: lifetime.signal,
      })) {
        if (lifetime.signal.aborted) return
        if (item.location?.directory !== location.directory || item.location.workspaceID !== location.workspaceID) continue
        // A running step can retain its original Location services after reload, before plugin cleanup runs.
        if (item.type === "location.shutdown") return
        const { sessionID } = item.data
        if (item.type === "session.inbox.enqueued") {
          const { item: input, inboxID } = item.data
          if (input.type === "user" && modeOf(sessionID) !== "off") media.remember(sessionID, inboxID, input.payload.files)
        } else {
          if (item.type === "session.deleted") overrides.delete(sessionID)
          media.release(sessionID, item.type === "session.deleted")
        }
      }
    } catch {
      if (!lifetime.signal.aborted) console.warn("[opencode-chatgpt-image] Lost the Location event stream; disabling image tools until reload.")
    } finally {
      dispose()
    }
  }
  return { defaultMode, modeOf, setMode, media, signal: lifetime.signal, watch, dispose }
}

export async function withSessionModes(
  ctx: Context,
  tools: { chatgpt: Info<Record<string, unknown>>; api?: Info<Record<string, unknown>> },
  { defaultMode, modeOf, setMode, media, signal }: ReturnType<typeof createImageSessions>,
): Promise<Info[]> {
  const active = () => {
    if (signal.aborted) throw new DOMException("Image plugin unloaded; operation cancelled.", "AbortError")
  }
  const status = await ctx.rpc.register(ImageToggleRpc, {})
  await registerImageCatalog(ctx.session, {
    lifetime: signal,
    media,
    select(sessionID) {
      const mode = modeOf(sessionID)
      return mode === "off" ? undefined : tools[mode]
    },
  })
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
      if (action !== "status") setMode(sessionID, action)
      await status.events.emit("status", { sessionID, mode: modeOf(sessionID), defaultMode })
    },
  }))
  const guard = (mode: Exclude<ImageMode, "off">, tool: Info): Info => ({
    ...tool,
    async execute(input, call) {
      active()
      const current = modeOf(call.sessionID)
      if (mode !== current) throw new Error(`${tool.name} is unavailable in session image mode "${current}". No image request was submitted.`)
      // Since 2.6, codemode:false hides a tool from search but execute can still call it by name.
      if (call.codemode) throw new Error(`${tool.name} must be called directly, outside Code Mode. No image request was submitted.`)
      return tool.execute(input, call)
    },
  })
  const guarded = [guard("chatgpt", tools.chatgpt)]
  if (tools.api) guarded.push(guard("api", tools.api))
  return guarded
}
