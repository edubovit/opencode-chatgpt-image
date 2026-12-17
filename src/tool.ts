import { realpath } from "node:fs/promises"
import { basename, extname, relative } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { Info, Result, ToolContext } from "@opencode/plugin/promise/tool"
import { prepareCodexAuth, type CodexIntegration } from "./auth.ts"
import { waitFor } from "./cancellation.ts"
import { codexModel, codexRequestLimit, generateImage } from "./codex.ts"
import { reserveOutputs, resolveOutputPath, writeImage } from "./files.ts"
import { ImageRequestError } from "./image-response.ts"
import { apiRequestLimit, generateApiImages, type ApiImage, type ImageUpload } from "./openai.ts"
import { fileResources, fileSave, prepareReference, readReference, type Reference } from "./references.ts"
import { parseImageInput, toolDefinition, type ImageInput, type ImageRoute } from "./tool-input.ts"
import type { SessionMedia } from "./session-media.ts"

export type ImageContext = {
  location: { directory: string; workspaceID?: string; project: { id: string; directory: string } }
  integration: CodexIntegration
  permission: Pick<Plugin.Context["permission"], "assert">
  session: Pick<Plugin.Context["session"], "get" | "context">
}

type ToolOptions = { allowExternalReferences: boolean; media?: SessionMedia; timeoutMs?: number; fetcher?: typeof fetch }
type ApiInput = Extract<ImageInput, { name: "openai_image" }>

function apiSettings({ parameters, n, format }: ApiInput) {
  const { model, quality, size, complexity, frame_count, frame_duration_ms, svg_model } = parameters
  return {
    model, quality, size, n, output_format: format,
    ...(complexity !== undefined && { complexity }),
    ...(frame_count !== undefined && { frame_count }),
    ...(frame_duration_ms !== undefined && { frame_duration_ms }),
    ...(svg_model !== undefined && { svg_model }),
  }
}

function generationApproval(input: ImageInput, outputs: string[]) {
  if (input.name === "chatgpt_image") {
    return {
      resources: [codexModel],
      metadata: {
        description: "Send the prompt and references to OpenAI using the Codex allowance.",
        referenceCount: input.references.length,
        output_path: outputs[0],
      },
    }
  }
  const { model, svg_model } = input.parameters
  const description = svg_model
    ? "Pay for OpenAI image generation and SVG authoring."
    : "Pay for an OpenAI Images API request."
  return { resources: svg_model ? [model, svg_model] : [model], metadata: { description, ...apiSettings(input) } }
}

function outputNames({ outputPath, n }: ImageInput) {
  const extension = extname(outputPath)
  const stem = outputPath.slice(0, -extension.length)
  return Array.from({ length: n }, (_, i) => i === 0 ? outputPath : `${stem}-${i + 1}${extension}`)
}

async function prepareCall(ctx: ImageContext, call: ToolContext, signal: AbortSignal, input: ImageInput, { allowExternalReferences, media }: ToolOptions) {
  const { sessionID, agent, messageID, id } = call
  const getSession = () => waitFor(signal, () => ctx.session.get({ sessionID }, { signal })).catch(() => {
    throw new Error("OpenCode could not confirm the session Location. Check saved files and usage. Do not automatically retry.")
  })
  const { location: { directory }, projectID } = await getSession()
  if (ctx.location.workspaceID !== undefined) {
    throw new Error("Image tools require a server-local Location. Workspace connector files are not supported. No image request was made.")
  }
  if (relative(ctx.location.directory, directory) !== "" || ctx.location.project.id !== projectID) {
    throw new Error("The image tool location does not match the session. No image request was made.")
  }
  const checkLocation = async () => {
    const current = await getSession()
    if (current.location.directory !== directory || current.projectID !== projectID) {
      throw new Error("The session moved. No further output will be written. Do not automatically retry.")
    }
    signal.throwIfAborted()
  }

  const worktree = ctx.location.project.directory
  const root = await realpath(directory)
  const paths = outputNames(input)
  const outputs = await Promise.all(paths.map(path => resolveOutputPath(directory, path, input.format, root)))
  const prepare = (source: string) => prepareReference(directory, source, allowExternalReferences, worktree, root)
  const references = await Promise.all(input.references.map(prepare))
  const overlay = input.name === "openai_image" && input.overlay
    ? { kind: input.overlay.kind, reference: await prepare(input.overlay.source) }
    : undefined

  const authorize = (action: string, resources: string[], save = resources, metadata?: Record<string, unknown>) =>
    ctx.permission.assert({
      sessionID, agent, source: { type: "tool", messageID, id }, action, resources, save,
      ...(metadata && { metadata }),
    })
  const approval = generationApproval(input, outputs)
  await waitFor(signal, () => authorize(input.name, approval.resources, undefined, approval.metadata))
  const writeResources = outputs.flatMap((output, i) => fileResources(directory, worktree, root, paths[i]!, output))
  await waitFor(signal, () => authorize("edit", writeResources, fileSave(outputs)))

  let attachments: ReturnType<ImageContext["session"]["context"]> | undefined
  const loadAttachments = () => attachments ??= ctx.session.context({ sessionID }, { signal })
    .then(messages => media?.restore(sessionID, messages) ?? messages)
  const read = (reference: Reference, limit: number) => readReference(reference, signal, limit, authorize, loadAttachments)
  return { directory, paths, outputs, references, overlay, read, checkLocation }
}

type PreparedCall = Awaited<ReturnType<typeof prepareCall>>

async function loadInputs(ctx: ImageContext, input: ImageInput, { read, references, overlay }: PreparedCall, signal: AbortSignal) {
  if (input.name === "chatgpt_image") {
    const images: string[] = []
    let remaining = codexRequestLimit
    for (const reference of references) {
      const { mime, bytes } = await read(reference, 10 * 1024 * 1024)
      const prefix = `data:${mime};base64,`
      remaining -= prefix.length + Math.ceil(bytes.length / 3) * 4
      if (remaining < 0) throw new Error("Encoded references exceed the 48 MiB Codex request limit.")
      images.push(prefix + bytes.toString("base64"))
    }
    const confirmAuth = await waitFor(signal, () => prepareCodexAuth(ctx.integration, signal))
    return { name: input.name, confirmAuth, request: { prompt: input.prompt, background: input.background, images } }
  }

  let remaining = apiRequestLimit
  const upload = async (reference: Reference, limit = 49_999_999) => {
    if (remaining <= 0) throw new Error("Combined image uploads exceed the 200 MiB limit.")
    const image = await read(reference, Math.min(remaining, limit))
    remaining -= image.bytes.length
    return image
  }
  const images: ImageUpload[] = []
  for (const reference of references) images.push(await upload(reference))
  const overlays: { mask?: ImageUpload; markup?: ImageUpload } = {}
  if (overlay) {
    const { kind, reference } = overlay
    const image = await upload(reference, kind === "mask" ? 3_999_999 : undefined)
    if (image.mime !== "image/png") throw new Error(`${kind} must be PNG.`)
    overlays[kind] = image
  }
  return { name: input.name, parameters: { ...input.parameters, prompt: input.prompt }, images, overlays }
}

function toolResult(input: ImageInput, paths: string[], images: ApiImage[]): Result {
  const { bytes, reported, usage } = images[0]!
  const text = [`Saved ${paths.join(", ")}`]
  let metadata: Record<string, unknown>
  if (input.name === "chatgpt_image") {
    text.push("Used the Codex subscription image backend. The effective image model and variant are unverified.")
    metadata = { output_path: paths[0], requested_model: codexModel, effective_model: null, bytes: bytes.length }
  } else {
    const { model, ...settings } = apiSettings(input)
    text.push(`Billed to the OpenAI API. Requested model: ${model}; quality: ${settings.quality}; size: ${settings.size}.`)
    if (settings.svg_model) text.push(`SVG authoring model: ${settings.svg_model} (additional authoring charges).`)
    metadata = { output_paths: paths, requested_model: model, ...settings }
  }
  if (reported) text.push(`Reported settings: ${JSON.stringify(reported)}`)
  if (usage) text.push(`Reported usage: ${JSON.stringify(usage)}`)
  return {
    content: [
      { type: "text", text: text.join("\n") },
      ...images.map(({ bytes, mime }, i) => ({
        type: "file" as const, uri: `data:${mime};base64,${bytes.toString("base64")}`, mime, name: basename(paths[i]!),
      })),
    ],
    metadata: { ...metadata, ...(reported && { reported }), ...(usage && { usage }) },
  }
}

export function createImageTool(
  ctx: ImageContext, lifetime: AbortSignal, route: ImageRoute,
  options: ToolOptions,
): Info<Record<string, unknown>> {
  const { timeoutMs = 300_000, fetcher = fetch } = options
  return {
    ...toolDefinition(route),
    async execute(value, call) {
      const input = parseImageInput(value, route)
      const deadline = new AbortController()
      const timer = setTimeout(() => deadline.abort(), timeoutMs)
      timer.unref()
      const signal = AbortSignal.any([call.signal, lifetime, deadline.signal])
      const saved: string[] = []
      let saving: string | undefined
      let releaseOutputs: (() => void) | undefined
      let submitted = false
      try {
        const prepared = await prepareCall(ctx, call, signal, input, options)
        const { directory, paths, outputs, checkLocation } = prepared
        const ready = await loadInputs(ctx, input, prepared, signal)
        const progress = ready.name === "chatgpt_image" ? { output_path: outputs[0] } : { output_paths: [...outputs] }
        await waitFor(signal, () => call.progress({ status: "generating", ...progress }))
        releaseOutputs = await reserveOutputs(directory, paths, outputs, input.format)
        await checkLocation()

        let images: ApiImage[]
        if (ready.name === "chatgpt_image") {
          const auth = await waitFor(signal, ready.confirmAuth)
          await checkLocation()
          submitted = true
          const image = await generateImage(ready.request, auth, signal, fetcher)
          images = [{ ...image, mime: "image/png" }]
        } else {
          submitted = true
          images = await generateApiImages(ready.parameters, ready.images, ready.overlays, route.apiKey, signal, fetcher)
        }

        for (const [i, image] of images.entries()) {
          await checkLocation()
          saving = outputs[i]!
          await writeImage(directory, saving, image.bytes, signal, input.format)
          saved.push(saving)
          saving = undefined
        }
        return toolResult(input, saved, images)
      } catch (error) {
        const partial = saved.length ? ` Files already saved: ${saved.join(", ")}.` : ""
        if (signal.aborted) {
          const timedOut = deadline.signal.aborted
          throw new ImageRequestError(timedOut ? "timeout" : "cancelled", `Image generation ${timedOut ? "timed out" : "cancelled"}.${partial}`, {
            phase: submitted ? "dispatch" : "local", outcome: submitted ? "ambiguous" : "not_submitted",
          })
        }
        if (saving || saved.length) {
          const failure = saving ? `Could not save ${saving}.` : "Could not finish processing the images."
          throw new Error(`${failure}${partial} OpenAI returned a result and usage may have been charged. Do not automatically retry.`)
        }
        throw error
      } finally {
        releaseOutputs?.()
        clearTimeout(timer)
      }
    },
  }
}
