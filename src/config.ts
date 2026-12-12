import { parseApiDefaults, type ApiDefaults } from "./api-parameters.ts"

export const imageModes = ["off", "chatgpt", "api"] as const
export type ImageMode = (typeof imageModes)[number]
export type PluginConfig = {
  defaultMode: ImageMode
  apiKey?: string
  defaults: ApiDefaults
  allowExternalReferences: boolean
}

export function isImageMode(value: unknown): value is ImageMode {
  return imageModes.some(mode => mode === value)
}

export function plainObject(value: unknown, message: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(message)
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) throw new Error(message)
  return value as Record<string, unknown>
}

export function parseConfig(value: unknown = {}): PluginConfig {
  const options = plainObject(value, "Plugin options must be an object.")
  const known = ["defaultMode", "apiKey", "defaults", "allowExternalReferences"]
  if (Object.keys(options).some(key => !known.includes(key))) throw new Error("Unknown plugin option.")
  const { allowExternalReferences = true, defaults = {} } = options
  if (typeof allowExternalReferences !== "boolean") throw new Error("allowExternalReferences must be a boolean.")
  const defaultMode = Object.hasOwn(options, "defaultMode") ? options.defaultMode : "chatgpt"
  if (!isImageMode(defaultMode)) throw new Error("defaultMode must be off, chatgpt or api.")
  const apiKey = typeof options.apiKey === "string" && !/[\r\n]|\{env:[^}]*\}/i.test(options.apiKey)
    ? options.apiKey.trim()
    : undefined
  if (defaultMode === "api" && !apiKey) {
    throw new Error("API mode requires a nonempty apiKey without line breaks. Host environment placeholders must be resolved before plugin setup.")
  }
  return {
    defaultMode,
    ...(apiKey ? { apiKey } : {}),
    defaults: parseApiDefaults(plainObject(defaults, "Image parameters must be an object.")),
    allowExternalReferences,
  }
}
