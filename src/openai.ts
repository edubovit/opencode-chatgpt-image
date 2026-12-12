import { posix } from "node:path"
import { isOutputFormat, isSvgModel, type OutputFormat } from "./api-parameters.ts"
import { validGif, validSvg } from "./extra-formats.ts"
import { decodeImage, imageResponseError, type ImageResponseMetadata } from "./image-response.ts"
import { localImageError, sendImageRequest } from "./image-transport.ts"
import { generatedRasterMime } from "./raster.ts"

export type ImageUpload = { bytes: Buffer; mime: string; name: string }
export type ApiImage = { bytes: Buffer; mime: string } & ImageResponseMetadata
type Parameters = Readonly<Record<string, string | number>>
type Overlays = { mask?: ImageUpload; markup?: ImageUpload }

export const apiRequestLimit = 200 * 1024 * 1024
const maxResponseBytes = 256 * 1024 * 1024

function checkRequestSize(size: number) {
  if (size > apiRequestLimit) throw localImageError("OpenAI image request exceeds the 200 MiB upload and parameter limit.")
}

function imageMime(bytes: Buffer, format: OutputFormat): string {
  if (format === "svg") {
    if (validSvg(bytes)) return "image/svg+xml"
  } else if (format === "gif") {
    if (validGif(bytes)) return "image/gif"
  } else {
    const mime = generatedRasterMime(bytes)
    if (!mime) throw imageResponseError("OpenAI returned an invalid or truncated PNG, JPEG, or WebP image.")
    if (mime === `image/${format}`) return mime
  }
  throw imageResponseError("OpenAI returned invalid, unsafe or unsupported image data that does not match the requested output format.")
}

function multipart(
  entries: [string, string | number][],
  size: number,
  images: readonly ImageUpload[],
  overlays: Overlays,
  signal: AbortSignal,
) {
  const uploads: [string, ImageUpload][] = images.map(image => ["image[]", image])
  if (overlays.mask) uploads.push(["mask", overlays.mask])
  if (overlays.markup) uploads.push(["markup", overlays.markup])
  for (const [, upload] of uploads) {
    size += upload.bytes.length
    checkRequestSize(size)
  }
  const body = new FormData()
  for (const [key, value] of entries) body.append(key, String(value))
  for (const [key, image] of uploads) {
    signal.throwIfAborted()
    const name = posix.basename(image.name.replaceAll("\\", "/"))
    const { buffer, byteOffset, byteLength } = image.bytes
    // Blob takes its own snapshot; only shared memory needs a separate copy.
    const source = buffer instanceof ArrayBuffer
      ? new Uint8Array(buffer, byteOffset, byteLength)
      : Uint8Array.from(image.bytes)
    body.append(key, new Blob([source], { type: image.mime }), name)
  }
  return body
}

function generationBody(entries: [string, string | number][], svgModel: string | number | undefined) {
  const fields = Object.fromEntries(entries)
  const body = JSON.stringify(svgModel ? { ...fields, svg: { model: svgModel } } : fields)
  checkRequestSize(Buffer.byteLength(body))
  return body
}

export async function generateApiImages(
  parameters: Parameters,
  images: readonly ImageUpload[],
  overlays: Overlays,
  apiKey: string | undefined,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<ApiImage[]> {
  return sendImageRequest("OpenAI", signal, fetcher, () => {
    if (!apiKey?.trim()) throw localImageError("An OpenAI API key must be configured.", "authentication")
    const editing = images.length > 0
    if ((overlays.mask || overlays.markup) && !editing) throw localImageError("An image mask or markup requires a reference image.")
    const count = Number(parameters.n ?? 1)
    const format = parameters.output_format ?? "png"
    if (!Number.isSafeInteger(count) || count < 1) throw localImageError("The requested image count must be a positive integer.")
    if (!isOutputFormat(format)) throw localImageError("Output format must be PNG, JPEG, WebP, SVG or GIF.")
    if ((format === "svg" || format === "gif") && (!String(parameters.model).startsWith("gpt-image-2.6-")
      || editing || (format === "svg" && count !== 1) || parameters.output_compression !== undefined)) {
      throw localImageError("SVG/GIF require 2.6 generation without references or compression; SVG requires one output.")
    }
    if (format === "svg" ? !isSvgModel(parameters.svg_model) : parameters.svg_model !== undefined) {
      throw localImageError("SVG requires a valid svg_model; other formats must omit it.")
    }
    const entries = Object.entries(parameters).filter(([key]) => !["orientation", "response_format", "stream", "svg_model"].includes(key))
    let parameterBytes = 0
    for (const [key, value] of entries) {
      parameterBytes += Buffer.byteLength(key) + Buffer.byteLength(String(value))
      checkRequestSize(parameterBytes)
    }
    return {
      url: `https://api.openai.com/v1/images/${editing ? "edits" : "generations"}`,
      headers: { Authorization: `Bearer ${apiKey}` },
      body: editing
        ? multipart(entries, parameterBytes, images, overlays, signal)
        : generationBody(entries, parameters.svg_model),
      maxResponseBytes,
      decode(data, metadata) {
        if (data.length !== count) throw imageResponseError("OpenAI did not return the requested number of images.")
        return data.map((image, index) => {
          signal.throwIfAborted()
          const bytes = decodeImage("OpenAI", image)
          const mime = imageMime(bytes, format)
          return index === 0 ? { bytes, mime, ...metadata } : { bytes, mime }
        })
      },
    }
  })
}
