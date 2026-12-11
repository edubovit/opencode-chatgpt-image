import { isDeepStrictEqual } from "node:util"
import { Plugin } from "@opencode/plugin"
import { createImageTool, waitFor } from "./tool.ts"
import { createApiImageTool } from "./api-tool.ts"
import { parseConfig, type PluginConfig } from "./config.ts"
import { filterImageTools, nativeImageTools, withSessionModes } from "./session-mode.ts"
import { attachmentManifest, requestImages } from "./attachments.ts"

// Host input repair drops unknown keys and some nulls on closed schemas. Preserve them for executor validation.
const rawInput = { type: "object", additionalProperties: true }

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
      for (const hook of ["context", "compaction", "generate"] as const) {
        await ctx.session.hook(hook, event => filterImageTools(event))
      }
      console.warn("[opencode-chatgpt-image] Invalid configuration; image tools disabled. Check defaultMode, apiKey and defaults. Remove the old mode and enabledByDefault options.")
      return
    }
    const lifetime = new AbortController()
    const { apiKey, defaults, allowExternalReferences, defaultMode } = config
    const chatgpt = createImageTool(ctx, lifetime.signal, undefined, undefined, allowExternalReferences)
    const api = apiKey ? createApiImageTool(ctx, lifetime.signal, { apiKey, defaults, allowExternalReferences }) : undefined
    const tools = await withSessionModes(ctx, { chatgpt, api }, defaultMode, lifetime.signal)
    for (const hook of ["context", "compaction", "generate"] as const) {
      await ctx.session.hook(hook, async event => {
        const selected = event.tools[chatgpt.name] ? chatgpt : api
        if (!selected || lifetime.signal.aborted) return
        const definition = event.tools[selected.name]
        if (!definition || !isDeepStrictEqual(definition.input, rawInput)) return
        definition.input = structuredClone(selected.input)
        if (hook === "compaction") return
        // The Claude Agent bridge truncates tool descriptions, but forwards the parameter schema.
        const { reference_images: references } = definition.input.properties as { reference_images: { description: string } }
        try {
          const images = requestImages(event.messages)
          if (!images.length) return
          const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)])
          const messages = await waitFor(signal, () => ctx.session.context({ sessionID: event.sessionID }, { signal }))
          references.description += `\n${attachmentManifest(messages, images)}`
        } catch {
          references.description += "\nSession attachment list unavailable. Do not guess attachment handles or silently omit requested references."
        }
      })
    }
    await ctx.tool.transform(editor => {
      for (const tool of tools) editor.add({ ...tool, input: { ...rawInput } })
    })
    return () => lifetime.abort()
  },
})
