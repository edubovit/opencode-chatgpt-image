import { Plugin } from "@opencode/plugin"
import { createImageTool, waitFor } from "./tool.ts"
import { createApiImageTool } from "./api-tool.ts"
import { parseConfig, type PluginConfig } from "./config.ts"
import { withSessionModes } from "./session-mode.ts"
import { attachmentManifest } from "./attachments.ts"

export default Plugin.define({
  id: "opencode-chatgpt-image",
  async setup(ctx) {
    await ctx.tool.transform(editor => {
      editor.remove("generate_image")
      editor.remove("experimental_image_generate")
    })
    let config: PluginConfig
    try {
      config = parseConfig(ctx.options)
    } catch {
      console.warn("[opencode-chatgpt-image] Invalid configuration; image tools disabled. Check defaultMode, apiKey and defaults. Remove the old mode and enabledByDefault options.")
      return
    }
    const lifetime = new AbortController()
    const { apiKey, defaults, allowExternalReferences, defaultMode } = config
    const chatgpt = createImageTool(ctx, lifetime.signal, undefined, undefined, allowExternalReferences)
    const api = apiKey ? createApiImageTool(ctx, lifetime.signal, { apiKey, defaults, allowExternalReferences }) : undefined
    const tools = await withSessionModes(ctx, { chatgpt, api }, defaultMode, lifetime.signal)
    for (const hook of ["context", "generate"] as const) {
      await ctx.session.hook(hook, async event => {
        const definition = event.tools[chatgpt.name] ?? (api && event.tools[api.name])
        if (!definition || lifetime.signal.aborted) return
        try {
          const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)])
          const messages = await waitFor(signal, () => ctx.session.context({ sessionID: event.sessionID }, { signal }))
          definition.description += `\n${attachmentManifest(messages)}`
        } catch {
          definition.description += "\nSession attachment list unavailable. Do not guess attachment handles or silently omit requested references."
        }
      })
    }
    await ctx.tool.transform(editor => {
      for (const tool of tools) editor.add(tool)
    })
    return () => lifetime.abort()
  },
})
