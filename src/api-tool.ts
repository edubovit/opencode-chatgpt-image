import { realpath } from "node:fs/promises"
import { basename, extname } from "node:path"
import type { Info } from "@opencode/plugin/promise/tool"
import { apiParameterProperties, clearableApiParameters, resolveApiParameters, type ApiDefaults } from "./config.ts"
import { generateApiImages, type ImageUpload } from "./openai.ts"
import { resolveOutputPath, writeImage } from "./files.ts"
import { fileResources, fileSave, prepareReference, readReference, type Reference } from "./references.ts"
import { sessionWorktree, waitFor, type ImageContext } from "./tool.ts"
import { ImageRequestError } from "./image-response.ts"
import { referenceAdvice } from "./attachments.ts"

type ApiConfig = { apiKey: string; defaults: ApiDefaults; allowExternalReferences: boolean }
const fileFields = ["prompt", "output_path", "reference_images", "mask", "markup"]

function parseInput(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected image tool arguments.")
  const input = value as Record<string, unknown>
  if (typeof input.prompt !== "string" || !input.prompt.trim() || input.prompt.length > 32_000) throw new Error("prompt must contain 1–32000 characters.")
  if (typeof input.output_path !== "string" || !input.output_path.trim()) throw new Error("output_path is required.")
  const references = input.reference_images === undefined ? [] : input.reference_images
  if (!Array.isArray(references) || references.length > 16 || references.some(path => typeof path !== "string" || !path.trim())) throw new Error("reference_images must contain at most sixteen nonempty attachment handles, paths or HTTPS URLs.")
  for (const field of ["mask", "markup"]) {
    if (input[field] !== undefined && (typeof input[field] !== "string" || !input[field].trim())) throw new Error(`${field} must be a nonempty PNG attachment handle, path or HTTPS URL.`)
  }
  if (input.mask !== undefined && input.markup !== undefined) throw new Error("mask and markup are mutually exclusive.")
  if (!references.length && (input.mask !== undefined || input.markup !== undefined)) throw new Error("mask and markup require reference_images.")
  return {
    prompt: input.prompt, output_path: input.output_path, references: references as string[],
    mask: input.mask as string | undefined, markup: input.markup as string | undefined,
    overrides: Object.fromEntries(Object.entries(input).filter(([key]) => !fileFields.includes(key))),
  }
}

export function createApiImageTool(ctx: ImageContext, lifetime: AbortSignal, config: ApiConfig, timeoutMs = 300_000, fetcher: typeof fetch = fetch): Info {
  const defaultAdvice = "DEFAULTS: omitted arguments inherit configured values; omission does not unset them. Any nonempty reference_images selects EDITING, even when creating a new picture using identity/style references. For EVERY reference-image call, pass moderation:null to clear any generation-only default. Clear other incompatible optional defaults with null: output_compression when switching to PNG/SVG/GIF; frame_count and frame_duration_ms outside GIF; svg_model outside SVG; input_fidelity outside supported edits; complexity on older models. Required controls (model, size, quality, output_format, n) need explicit compatible values, not null. Resolve these combinations before starting a batch. "
  const properties = Object.fromEntries(Object.entries(apiParameterProperties).map(([key, schema]) => [key, {
    ...(clearableApiParameters.includes(key) ? {
      anyOf: [schema, { type: "null" as const }], description: `${schema.description} Pass null to clear a configured default.`,
    } : schema),
    ...(config.defaults[key] === undefined || key === "user" || key === "safety_identifier" ? {} : {
      default: config.defaults[key], description: `${schema.description} Configured default: ${JSON.stringify(config.defaults[key])}.${clearableApiParameters.includes(key) ? " Pass null to clear it." : ""}`,
    }),
  }]))
  return {
    name: "openai_image",
    description: defaultAdvice + "Generate or edit images using the paid OpenAI Images API, not ChatGPT subscription allowance. Only generate when the user requests an image. Caller parameters override configured defaults. Returns all images as new local files and attachments. Relative paths use the server-local Location directory; outputs must stay inside it. Workspace connectors are not supported. References may be session attachment handles, public HTTPS URLs or local files; external local files are enabled by default, subject to file permissions and allowExternalReferences configuration. Supports up to 16 reference images, masks or markup, and PNG/JPEG/WebP outputs. GPT Image 2.6 also supports generation-only SVG (n=1) and animated GIF, without references. Use complexity low for focused edits; medium/high for complex scenes. For GIF, describe motion and looping and prefer size:auto to avoid inheriting 4K frame size. For n>1, output_path is the first file; others add -2, -3, etc. Existing files are never overwritten. No automatic retries or subscription fallback. Streaming previews are not supported. " + referenceAdvice,
    input: {
      type: "object",
      properties: {
        prompt: { type: "string", minLength: 1, maxLength: 32_000, description: "Describe the desired result, each selected reference's role by upload order, and what to preserve versus change. n produces variations of this same prompt, not separately specified scenes." },
        output_path: { type: "string", minLength: 1, description: "New output path; extension must match output_format (PNG by default)." },
        reference_images: { type: "array", maxItems: 16, items: { type: "string", minLength: 1 }, description: "Any nonempty list selects EDITING, including identity/style references for a new picture. Always also pass moderation:null; omission retains the configured generation-only default. Use exact attachment: handles, local paths, or public HTTPS PNG/JPEG/WebP URLs; each less than 50 MB. Upload order defines image 1, image 2, etc. External local paths require allowExternalReferences." },
        mask: { type: "string", minLength: 1, description: "Optional PNG attachment handle, local path or public HTTPS URL, less than 4 MB, first-reference dimensions; transparent pixels select edits. Exclusive with markup. Native 2.6 masks can return black-filled edit regions even with valid input. Prefer markup for localized 2.6 edits when an alpha mask is not specifically required. Inspect the result; never invert masks, convert to markup without approval, switch models or retry automatically to hide a bad result." },
        markup: { type: "string", minLength: 1, description: "Optional transparent PNG attachment handle, local path or public HTTPS URL for GPT Image 2.5/2.6 edits. Preferred over native masks for localized 2.6 changes when suitable, without guaranteeing exact pixel preservation. Use a separate annotation layer, not a flattened marked-up photo; match the first reference's dimensions after orientation. Exclusive with mask." },
        ...properties,
      },
      required: ["prompt", "output_path"], additionalProperties: false,
    },
    options: { codemode: false },
    async execute(value, call) {
      const input = parseInput(value)
      const { parameters, format, n } = resolveApiParameters(config.defaults, input.overrides, input.references.length > 0)
      const controls = Object.fromEntries(["complexity", "frame_count", "frame_duration_ms", "svg_model"].filter(key => parameters[key] !== undefined).map(key => [key, parameters[key]]))
      if (input.markup && !/^gpt-image-2\.[56]-/.test(String(parameters.model))) throw new Error("markup requires a GPT Image 2.5 or 2.6 model.")
      const deadline = new AbortController()
      const timer = setTimeout(() => deadline.abort(), timeoutMs)
      timer.unref()
      const signal = AbortSignal.any([call.signal, lifetime, deadline.signal])
      const saved: string[] = []
      let submitted = false
      try {
        const session = await waitFor(signal, () => ctx.session.get({ sessionID: call.sessionID }, { signal }))
        const directory = session.location.directory
        const worktree = sessionWorktree(ctx.location, session)
        const root = await realpath(directory)
        const extension = extname(input.output_path)
        const paths = Array.from({ length: n }, (_, i) => i === 0 ? input.output_path : `${input.output_path.slice(0, -extension.length)}-${i + 1}${extension}`)
        const outputs = await Promise.all(paths.map(path => resolveOutputPath(directory, path, format)))
        const prepare = (path: string) => prepareReference(directory, path, config.allowExternalReferences ?? true, worktree)
        const references = await Promise.all(input.references.map(prepare))
        const mask = input.mask ? await prepare(input.mask) : undefined
        const markup = input.markup ? await prepare(input.markup) : undefined
        const assert = (action: string, resources: string[], save = resources) => waitFor(signal, () => ctx.permission.assert({
          sessionID: call.sessionID, agent: call.agent, source: { type: "tool", messageID: call.messageID, id: call.id },
          action, resources, save,
          ...(action === "openai_image" ? { metadata: { description: format === "svg" ? "Billed OpenAI API image request plus SVG authoring-model charges." : "Billed OpenAI API image request.", model: parameters.model, quality: parameters.quality, size: parameters.size, n, output_format: format, ...controls } } : {}),
        }))
        await assert("openai_image", [String(parameters.model), ...(format === "svg" ? [String(parameters.svg_model)] : [])])
        await assert("edit", outputs.flatMap((output, i) => fileResources(directory, worktree, root, paths[i]!, output)), fileSave(outputs))
        const images: ImageUpload[] = []
        const overlays: { mask?: ImageUpload; markup?: ImageUpload } = {}
        let uploadBytes = 0
        let attachments: ReturnType<ImageContext["session"]["context"]> | undefined
        const loadAttachments = () => attachments ??= ctx.session.context({ sessionID: call.sessionID }, { signal })
        const upload = async (reference: Reference, limit: number) => {
          const image = await readReference(reference, signal, limit, assert, loadAttachments)
          uploadBytes += image.bytes.length
          if (uploadBytes > 200 * 1024 * 1024) throw new Error("Combined image uploads exceed the 200 MiB limit.")
          return image
        }
        for (const path of references) images.push(await upload(path, 49_999_999))
        for (const [kind, path] of [["mask", mask], ["markup", markup]] as const) {
          if (!path) continue
          const image = await upload(path, kind === "mask" ? 3_999_999 : 49_999_999)
          if (image.mime !== "image/png") throw new Error(`${kind} must be PNG.`)
          overlays[kind] = image
        }
        const checkLocation = async () => {
          const current = await waitFor(signal, () => ctx.session.get({ sessionID: call.sessionID }, { signal }))
          if (current.location.directory !== directory || current.projectID !== session.projectID) throw new Error("The session moved. No further output will be written; do not automatically retry.")
          signal.throwIfAborted()
        }
        await waitFor(signal, () => call.progress({ status: "generating", output_paths: outputs }))
        await checkLocation()
        submitted = true
        const results = await generateApiImages({ ...parameters, prompt: input.prompt }, images, overlays, config.apiKey, signal, fetcher)
        for (const [i, image] of results.entries()) {
          await checkLocation()
          await writeImage(directory, outputs[i]!, image.bytes, signal, format)
          saved.push(outputs[i]!)
        }
        return {
          content: [
            { type: "text", text: `Saved ${saved.join(", ")}\nBilled to the OpenAI API. Requested model: ${parameters.model}; quality: ${parameters.quality}; size: ${parameters.size}.${format === "svg" ? ` SVG authoring model: ${parameters.svg_model} (additional authoring charges).` : ""}${results[0]?.reported ? `\nReported settings: ${JSON.stringify(results[0].reported)}` : ""}${results[0]?.usage ? `\nReported usage: ${JSON.stringify(results[0].usage)}` : ""}` },
            ...results.map((image, i) => ({ type: "file" as const, uri: `data:${image.mime};base64,${image.bytes.toString("base64")}`, mime: image.mime, name: basename(outputs[i]!) })),
          ],
          metadata: { output_paths: saved, requested_model: parameters.model, quality: parameters.quality, size: parameters.size, n, output_format: format, ...controls, ...(results[0]?.reported ? { reported: results[0].reported } : {}), ...(results[0]?.usage ? { usage: results[0].usage } : {}) },
        }
      } catch (error) {
        const partial = saved.length ? ` Files already saved: ${saved.join(", ")}.` : ""
        if (deadline.signal.aborted || signal.aborted) throw new ImageRequestError(deadline.signal.aborted ? "timeout" : "cancelled", `Image generation ${deadline.signal.aborted ? "timed out" : "cancelled"}.${partial}`, {
          phase: submitted ? "dispatch" : "local", outcome: submitted ? "ambiguous" : "not_submitted",
        })
        if (saved.length) throw new Error(`Could not save all generated images. Do not automatically retry.${partial}`)
        throw error
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
