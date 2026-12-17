import type { Rpc } from "@opencode/plugin/rpc"
import type { Plugin } from "@opencode/plugin/tui"
import { imageModes, isImageMode, type ImageMode } from "./config.ts"

export type ToggleStatus = {
  sessionID: string
  mode: ImageMode
  defaultMode: ImageMode
}

const modeSchema = { type: "string", enum: imageModes } as const
const labels: Record<ImageMode, string> = {
  off: "Off",
  chatgpt: "ChatGPT subscription",
  api: "Paid OpenAI API",
}

export const ImageToggleRpc = {
  id: "opencode-chatgpt-image.toggle",
  methods: {},
  events: {
    status: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          mode: modeSchema,
          defaultMode: modeSchema,
        },
        required: ["sessionID", "mode", "defaultMode"],
        additionalProperties: false,
      },
    },
  },
} as const satisfies Rpc.Definition

function isToggleStatus(value: Record<string, unknown>): value is ToggleStatus {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const keys = Object.keys(value)
  const { required, properties } = ImageToggleRpc.events.status.schema
  return keys.length === required.length && keys.every(key => Object.hasOwn(properties, key))
    && typeof value.sessionID === "string" && isImageMode(value.mode) && isImageMode(value.defaultMode)
}

export function subscribeImageToggle(context: Plugin.Context): () => void {
  let disposed = false
  // The TUI reconnects its event bus; a direct RPC listener ends with the stream.
  const unsubscribe = context.data.on(`rpc.${ImageToggleRpc.id}.status`, event => {
    const status = event.data
    if (disposed || !isToggleStatus(status)) return
    const route = context.ui.router.current()
    if (route.type !== "session" || route.sessionID !== status.sessionID) return
    const session = context.data.session.get(route.sessionID)
    if (session?.location.directory !== event.location.directory) return
    context.ui.toast.show({
      title: "Images",
      message: `${labels[status.mode]} (default: ${labels[status.defaultMode]})`,
      variant: "info",
    })
  })
  return () => {
    disposed = true
    unsubscribe()
  }
}
