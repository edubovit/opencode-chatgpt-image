const outputFormats = ["png", "jpeg", "webp", "svg", "gif"] as const
export type OutputFormat = (typeof outputFormats)[number]
export type ApiDefaults = Record<string, string | number>

type ApiParameters = ApiDefaults & {
  model: string
  size: string
  quality: string
  background: string
  output_format: OutputFormat
  n: number
  frame_duration_ms?: number
  svg_model?: string
}

export function isOutputFormat(value: unknown): value is OutputFormat {
  return outputFormats.some(format => format === value)
}

export function isSvgModel(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
}

const models = [
  "gpt-image-2.6-sunburst", "gpt-image-2.6-flare",
  "gpt-image-2.5-sunburst", "gpt-image-2.5-sunburst-2026-09-08",
  "gpt-image-2.5-flare", "gpt-image-2.5-flare-2026-09-08",
  "gpt-image-2", "gpt-image-1.5", "gpt-image-1-mini",
]

type ParameterSchema = { description: string } & (
  | { type: "string"; enum?: readonly string[]; maxLength?: number }
  | { type: "integer"; minimum: number; maximum: number }
)

export const apiParameterProperties: Record<string, ParameterSchema> = {
  model: { type: "string", enum: models, description: "Image model, including gpt-image-2.6-sunburst. Changing model may require overriding quality and size." },
  size: { type: "string", description: "Plugin bounds for GPT Image 2/2.5/2.6: auto or WIDTHxHEIGHT, multiples of 16, edges at most 3840, aspect ratio at most 3:1, and 655360–8294400 pixels. Above 3686400 pixels is experimental. Older models: auto, 1024x1024, 1536x1024 or 1024x1536." },
  orientation: { type: "string", enum: ["horizontal", "vertical", "square", "auto"], description: "Auto preserves size. Horizontal/vertical swap edges; square uses the shorter edge. An explicit size overrides configured orientation unless orientation is also supplied. Non-auto requires a concrete effective size; this field is not sent to OpenAI." },
  quality: { type: "string", enum: ["auto", "low", "medium", "high", "xhigh", "max"], description: "xhigh/max require GPT Image 2.5 or 2.6; other supported models accept auto, low, medium or high." },
  background: { type: "string", enum: ["auto", "opaque", "transparent"], description: "Use PNG or WebP for transparent raster images. JPEG cannot be transparent." },
  n: { type: "integer", minimum: 1, maximum: 10, description: "Number of final images." },
  output_format: { type: "string", enum: outputFormats, description: "SVG/GIF require 2.6 and generation without references. SVG requires n=1 and svg_model (for example gpt-6-astra), billed in addition to the image model. Use size:auto for GIF unless frame dimensions are intentional; existing size defaults still apply." },
  svg_model: { type: "string", maxLength: 128, description: "Required for SVG only: authoring language model. gpt-6-astra is verified. Sent as svg.model; incurs authoring-model charges in addition to image generation and requires separate model approval." },
  complexity: { type: "string", enum: ["low", "medium", "high"], description: "2.6 planning effort, separate from quality. Prefer low for focused edits; medium/high for complex layouts. Omitted: API defaults high. Higher effort can increase latency and unwanted changes." },
  frame_count: { type: "integer", minimum: 2, maximum: 64, description: "GIF only: number of frames. API default 9. Frame size, count and n share a server-enforced pixel budget; prefer size:auto." },
  frame_duration_ms: { type: "integer", minimum: 20, maximum: 2000, description: "GIF only: milliseconds per frame, rounded to nearest 10 ms. API default 200. Describe motion and loop in prompt." },
  output_compression: { type: "integer", minimum: 0, maximum: 100, description: "Optional JPEG/WebP compression percentage, 0–100. Not supported for PNG." },
  moderation: { type: "string", enum: ["auto", "low"], description: "Generation ONLY (no reference_images). With any references, pass null, not auto or low: even identity/style references select editing. Omitting this field inherits a configured default and may fail locally before dispatch." },
  safety_identifier: { type: "string", maxLength: 128, description: "Optional stable safety identifier, at most 128 characters. Prefer a hash rather than personal information." },
  user: { type: "string", description: "Optional deprecated end-user identifier; prefer safety_identifier." },
  input_fidelity: { type: "string", enum: ["high", "low"], description: "Optional edit-only fidelity: high/low for GPT Image 1.5, low only for GPT Image 1 Mini. Not enabled for GPT Image 2/2.5/2.6." },
}

const baseline = {
  model: "gpt-image-2.6-sunburst",
  quality: "max",
  size: "3840x2160",
  output_format: "png",
  n: 1,
  background: "auto",
  orientation: "auto",
} satisfies ApiParameters

// Only fields with no built-in value can be removed with an explicit null.
function clearable(name: string) {
  return !Object.hasOwn(baseline, name)
}

export function parameterSchema(defaults: ApiDefaults) {
  return Object.fromEntries(Object.entries(apiParameterProperties).map(([name, schema]) => {
    const optional = clearable(name)
    const value = name === "user" || name === "safety_identifier" ? undefined : defaults[name]
    const { description: help, ...constraints } = schema
    let description = help
    if (value !== undefined) description += ` Configured default: ${JSON.stringify(value)}.`
    if (optional) description += " Pass null to clear a configured default."
    return [name, {
      ...(optional ? { anyOf: [constraints, { type: "null" }] } : constraints),
      ...(value === undefined ? {} : { default: value }),
      description,
    }]
  }))
}

function merge(defaults: Record<string, unknown>, overrides: Record<string, unknown>) {
  const merged: Record<string, unknown> = { ...baseline, ...defaults, ...overrides }
  for (const [name, value] of Object.entries(merged)) {
    if (!Object.hasOwn(apiParameterProperties, name)) {
      throw new Error("Unknown image parameter. Credentials, mode, endpoint and streaming settings are not image parameters.")
    }
    if (value === null && Object.hasOwn(overrides, name) && clearable(name)) {
      delete merged[name]
      continue
    }
    const schema = apiParameterProperties[name]!
    if (schema.type === "integer") {
      if (typeof value !== "number" || !Number.isInteger(value) || value < schema.minimum || value > schema.maximum) {
        throw new Error(`${name} must be an integer from ${schema.minimum} to ${schema.maximum}.`)
      }
    } else if (typeof value !== "string" || (schema.enum && !schema.enum.includes(value)) || (schema.maxLength !== undefined && value.length > schema.maxLength)) {
      throw new Error(`${name} must be a supported string value${schema.maxLength === undefined ? "." : ` of at most ${schema.maxLength} characters.`}`)
    }
  }
  return merged as ApiParameters
}

function dimensions(size: string): [number, number] | undefined {
  if (size === "auto") return undefined
  const match = /^([1-9]\d*)x([1-9]\d*)$/.exec(size)
  if (!match || match[0] !== size) throw new Error("size must be auto or positive integer WIDTHxHEIGHT dimensions.")
  return [Number(match[1]), Number(match[2])]
}

function validateSize(size: string, model: string, format: OutputFormat) {
  const edges = dimensions(size)
  if (!edges) return
  const validEdges = edges.every(edge => Number.isSafeInteger(edge) && edge % 16 === 0 && edge <= 3840)
  if (format === "gif") {
    if (!validEdges) throw new Error("GIF frame dimensions require multiples of 16, with edges at most 3840. Use size:auto for server-selected dimensions.")
    return edges
  }
  if (!model.startsWith("gpt-image-2")) {
    if (!["1024x1024", "1536x1024", "1024x1536"].includes(size)) {
      throw new Error("This model requires size auto, 1024x1024, 1536x1024 or 1024x1536. Override size when changing model.")
    }
    return edges
  }
  const [width, height] = edges
  const pixels = width * height
  if (!validEdges || Math.max(width, height) > 3 * Math.min(width, height) || pixels < 655_360 || pixels > 8_294_400) {
    throw new Error("size requires multiples of 16, edges at most 3840, aspect ratio at most 3:1, and 655360–8294400 total pixels.")
  }
  return edges
}

function orientedSize({ size, model, output_format: format, orientation }: ApiParameters): string {
  const edges = validateSize(size, model, format)
  if (orientation === "auto") return size
  if (!edges) throw new Error("Non-auto orientation requires a concrete size, not auto.")
  const short = Math.min(...edges)
  const long = Math.max(...edges)
  if (orientation === "horizontal") return `${long}x${short}`
  if (orientation === "vertical") return `${short}x${long}`
  const square = `${short}x${short}`
  validateSize(square, model, format)
  return square
}

function validateCompatibility(parameters: ApiParameters) {
  const { model, output_format: format, n, quality } = parameters
  const modern = model.startsWith("gpt-image-2.6-")
  if (parameters.complexity !== undefined && !modern) throw new Error("complexity requires GPT Image 2.6.")
  if (format === "svg" || format === "gif") {
    if (!modern) throw new Error("SVG/GIF output requires GPT Image 2.6.")
    if (format === "svg" && n !== 1) throw new Error("SVG output requires n=1.")
  }
  if (parameters.svg_model !== undefined && !isSvgModel(parameters.svg_model)) throw new Error("svg_model must be a valid authoring model ID.")
  if (format !== "gif" && (parameters.frame_count !== undefined || parameters.frame_duration_ms !== undefined)) throw new Error("Frame controls require GIF output. Clear inherited controls with null.")
  if (!isImage25Or26(model) && ["xhigh", "max"].includes(quality)) {
    throw new Error("quality xhigh/max require GPT Image 2.5 or 2.6. Override quality when changing model.")
  }
  if (format === "jpeg" && parameters.background === "transparent") throw new Error("Transparent backgrounds require png or webp output_format.")
  if (parameters.output_compression !== undefined && !["jpeg", "webp"].includes(format)) throw new Error("output_compression requires jpeg or webp output_format.")
  if (parameters.input_fidelity !== undefined) {
    if (model !== "gpt-image-1.5" && model !== "gpt-image-1-mini") throw new Error("input_fidelity is only supported for GPT Image 1.5 and GPT Image 1 Mini.")
    if (model === "gpt-image-1-mini" && parameters.input_fidelity !== "low") throw new Error("GPT Image 1 Mini only supports low input_fidelity.")
  }
}

export function isImage25Or26(model: string) {
  return /^gpt-image-2\.[56]-/.test(model)
}

export function parseApiDefaults(value: Record<string, unknown>): ApiDefaults {
  const defaults = merge(value, {})
  orientedSize(defaults)
  validateCompatibility(defaults)
  return defaults
}

export function resolveApiParameters(defaults: ApiDefaults, overrides: Record<string, unknown>, editing: boolean) {
  const parameters = merge(defaults, overrides)
  const { output_format: format, n, svg_model } = parameters
  if (Object.hasOwn(overrides, "size") && !Object.hasOwn(overrides, "orientation")) parameters.orientation = "auto"
  parameters.size = orientedSize(parameters)
  delete parameters.orientation
  validateCompatibility(parameters)
  if (editing && (format === "svg" || format === "gif")) {
    throw new Error("SVG/GIF output is generation-only; references, masks and markup cannot be used.")
  }
  if (format === "svg" && !svg_model) {
    throw new Error("SVG output requires svg_model (for example gpt-6-astra). The authoring model is billed separately from image generation.")
  }
  if (format !== "svg" && svg_model) throw new Error("svg_model requires SVG output. Clear an inherited value with null.")
  if (!editing && parameters.input_fidelity !== undefined) throw new Error("input_fidelity is only supported for edits.")
  if (editing && parameters.moderation !== undefined) {
    throw new Error('moderation is generation-only. Nonempty reference_images selects editing, including identity/style references. Pass "moderation": null to clear the configured or supplied value; omitting it retains the default. No image API request was submitted.')
  }
  if (parameters.frame_duration_ms !== undefined) parameters.frame_duration_ms = Math.round(parameters.frame_duration_ms / 10) * 10
  return { parameters, format, n }
}
