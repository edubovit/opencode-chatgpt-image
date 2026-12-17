import { isImage25Or26, parameterSchema, resolveApiParameters, type ApiDefaults } from "./api-parameters.ts"
import { plainObject } from "./config.ts"

export type ImageRoute =
  | { name: "chatgpt_image"; apiKey?: never }
  | { name: "openai_image"; apiKey: string; defaults: ApiDefaults }

const promptLimit = 32_000
const referenceLimits = { chatgpt_image: 5, openai_image: 16 }
const pathAdvice = "Call this tool directly outside Code Mode. Save new files in the server-local Location. Paths are relative to that directory, not cd or a paired machine. Workspace connectors are unsupported."
const referenceAdvice = [
  "To use a chat image, copy its exact attachment: handle from reference_images. Never guess paths, use [Image N] labels or paste base64.",
  "Describe each image's role in reference_images order (image 1, image 2, etc.), what to preserve (identity, composition, colors) and what to change.",
  "Put the edit target first. For revisions use the latest accepted PNG/JPEG/WebP first, plus original identity, product or style references as needed.",
  "Do not silently omit references or exceed the limit. Ask the user to reattach missing images.",
].join(" ")

const descriptions = {
  chatgpt_image: [
    "Generate or edit one PNG only when the user requests an image. Uses the active Codex login and ChatGPT allowance. No API-key fallback or automatic retries.",
    "Describe the desired size and style in the prompt. The backend chooses model, quality and dimensions.",
    pathAdvice, referenceAdvice,
  ].join(" "),
  openai_image: [
    "DEFAULTS: omitted fields inherit configured values. Any reference_images (even identity/style references) select editing: pass moderation:null.",
    "Clear incompatible defaults with null: output_compression outside JPEG/WebP, frame_count and frame_duration_ms outside GIF, svg_model outside SVG, input_fidelity outside supported edits, complexity on older models.",
    "Override model, size, quality, output_format and n with compatible values, never null. Check before batching.",
    "Generate or edit only when the user requests an image. Billed to the OpenAI API. No subscription fallback or automatic retries.",
    "Returns all images as attachments. For n>1 the plugin adds -2, -3, etc. to subsequent filenames.",
    "PNG/JPEG/WebP support edits. SVG and animated GIF require 2.6 without references. Prefer size:auto for GIF and complexity:low for focused edits.",
    pathAdvice, referenceAdvice,
  ].join(" "),
}

const mask = {
  type: "string", minLength: 1,
  description: [
    "PNG attachment handle, path or public HTTPS URL, under 4 MB, matching the first reference's dimensions. Transparent pixels select edits. Exclusive with markup.",
    "Native 2.6 masks can return black-filled edit regions even with valid input. Prefer markup for localized 2.6 edits unless an alpha mask is required.",
    "Inspect the result. Never invert masks, convert to markup without approval, switch models or retry automatically to hide a bad result.",
  ].join(" "),
}

const markup = {
  type: "string", minLength: 1,
  description: [
    "Transparent PNG annotation layer for GPT Image 2.5/2.6 edits. Use an attachment handle, path or public HTTPS URL. Exclusive with mask.",
    "Preferred over native masks for localized 2.6 changes when suitable, without guaranteeing exact pixel preservation.",
    "Use a separate annotation layer, not a flattened marked-up photo. Match the first reference's dimensions after orientation.",
  ].join(" "),
}

export function toolDefinition(route: ImageRoute) {
  const api = route.name === "openai_image"
  const limit = referenceLimits[route.name]
  const sources = "Use exact attachment: handles, local paths or public HTTPS PNG/JPEG/WebP URLs in upload order. External local files require allowExternalReferences."
  return {
    name: route.name,
    description: descriptions[route.name],
    options: { codemode: false },
    input: {
      type: "object",
      properties: {
        prompt: {
          type: "string", minLength: 1, maxLength: promptLimit,
          description: api
            ? "Describe the result and what to preserve or change. n produces variations of one prompt, not separately specified scenes."
            : "Describe the image or edit. Include the desired aspect ratio.",
        },
        output_path: {
          type: "string", minLength: 1,
          description: api ? "New file with extension matching output_format." : "New PNG file, for example output/hero.png.",
        },
        reference_images: {
          type: "array", maxItems: limit, items: { type: "string", minLength: 1 },
          description: api
            ? `Any nonempty list selects editing, even for identity or style. Pass moderation:null to clear the generation-only default. ${sources} Up to ${limit} images, each under 50 MB.`
            : `${sources} Up to ${limit} images, 10 MiB each.`,
        },
        ...(api
          ? { mask, markup, ...parameterSchema(route.defaults) }
          : { background: { type: "string", enum: ["opaque", "transparent"], description: "Requested background, default opaque." } }),
      },
      required: ["prompt", "output_path"],
      additionalProperties: false,
    },
  }
}

function parseOverlay(mask: unknown, markup: unknown, editing: boolean) {
  if (mask === undefined && markup === undefined) return
  if (mask !== undefined && markup !== undefined) throw new Error("mask and markup are mutually exclusive.")
  if (!editing) throw new Error("mask and markup require reference_images.")
  const kind = mask !== undefined ? "mask" : "markup"
  const source = kind === "mask" ? mask : markup
  if (typeof source !== "string" || !source.trim()) {
    throw new Error(`${kind} must be a nonempty PNG attachment handle, path or HTTPS URL.`)
  }
  return { kind, source } as const
}

export function parseImageInput(value: unknown, route: ImageRoute) {
  const input = plainObject(value, "Expected image tool arguments.")
  const { prompt, output_path: outputPath, reference_images: references = [], ...options } = input
  if (typeof prompt !== "string" || !prompt.trim() || prompt.length > promptLimit) {
    throw new Error(`prompt must contain 1–${promptLimit} characters.`)
  }
  if (typeof outputPath !== "string" || !outputPath.trim()) throw new Error("output_path is required.")
  const limit = referenceLimits[route.name]
  if (!Array.isArray(references) || references.length > limit || [...references].some(path => typeof path !== "string" || !path.trim())) {
    throw new Error(`reference_images must contain at most ${limit} nonempty attachment handles, paths or HTTPS URLs.`)
  }
  const files = { prompt, outputPath, references: references as string[] }
  if (route.name === "chatgpt_image") {
    if (Object.keys(options).some(key => key !== "background")) {
      throw new Error("Unknown image tool argument. ChatGPT does not support model, quality or exact size selection.")
    }
    const { background = "opaque" } = options
    if (background !== "opaque" && background !== "transparent") throw new Error("background must be opaque or transparent.")
    return { ...files, name: route.name, background, format: "png", n: 1 } as const
  }

  const { mask, markup, ...overrides } = options
  const editing = references.length > 0
  const overlay = parseOverlay(mask, markup, editing)
  const resolved = resolveApiParameters(route.defaults, overrides, editing)
  if (overlay?.kind === "markup" && !isImage25Or26(resolved.parameters.model)) {
    throw new Error("markup requires a GPT Image 2.5 or 2.6 model.")
  }
  return { ...files, name: route.name, overlay, ...resolved } as const
}

export type ImageInput = ReturnType<typeof parseImageInput>
