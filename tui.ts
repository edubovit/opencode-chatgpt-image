import type { Plugin } from "@opencode/plugin/tui"
import { subscribeImageToggle } from "./src/toggle-rpc.ts"
import { registerImageCommands } from "./src/tui-commands.ts"

export default {
  id: "opencode-chatgpt-image",
  setup(context) {
    const disposeCommands = registerImageCommands(context)
    const unsubscribe = subscribeImageToggle(context)
    return () => {
      disposeCommands()
      unsubscribe()
    }
  },
} satisfies Plugin.Definition
