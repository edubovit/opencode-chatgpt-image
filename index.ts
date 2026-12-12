import { Plugin } from "@opencode/plugin"
import { createImageTool } from "./src/tool.ts"
import { parseConfig, type PluginConfig } from "./src/config.ts"
import { withSessionModes } from "./src/session-mode.ts"
import { nativeImageTools, rawInput, registerImageCatalog } from "./src/tool-catalog.ts"

export default Plugin.define({
  id: "opencode-chatgpt-image",
  async setup(ctx) {
    await ctx.tool.transform(editor => {
      for (const name of nativeImageTools) editor.remove(name)
    })
    await ctx.tool.hook("execute.before", event => {
      const original = event.info
      if (nativeImageTools.includes(event.tool) || (original && !original.options?.namespace && nativeImageTools.includes(original.name))) {
        throw new Error("Native image generation is disabled. Check /images status. No image request was submitted.")
      }
    })
    let config: PluginConfig
    try {
      config = parseConfig(ctx.options)
    } catch {
      // A setup exception would restore the previous activation and its billing settings.
      await registerImageCatalog(ctx.session)
      console.warn("[opencode-chatgpt-image] Invalid configuration; image tools disabled. Check defaultMode, apiKey, defaults and allowExternalReferences. Remove the old mode and enabledByDefault options.")
      return
    }
    const lifetime = new AbortController()
    const { apiKey, defaults, allowExternalReferences, defaultMode } = config
    const chatgpt = createImageTool(ctx, lifetime.signal, { name: "chatgpt_image" }, { allowExternalReferences })
    const api = apiKey
      ? createImageTool(ctx, lifetime.signal, { name: "openai_image", apiKey, defaults }, { allowExternalReferences })
      : undefined
    const tools = await withSessionModes(ctx, { chatgpt, api }, defaultMode, lifetime.signal)
    await ctx.tool.transform(editor => {
      for (const tool of tools) editor.add({ ...tool, input: { ...rawInput } })
    })
    return () => lifetime.abort()
  },
})
