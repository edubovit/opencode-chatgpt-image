import type { Plugin } from "@opencode/plugin/tui"

export function registerImageCommands(context: Plugin.Context): () => void {
  let disposed = false
  const currentSession = () => {
    const route = context.ui.router.current()
    if (route.type === "session") return context.data.session.get(route.sessionID)
  }
  context.keymap.layer(() => ({
    mode: "global",
    commands: ([
      ["chatgpt", "Use ChatGPT subscription", "Image requests use your subscription quota."],
      ["api", "Use paid OpenAI API", "Image requests are billed separately to your OpenAI API account."],
      ["off", "Disable image tools", "Turn off image tools for this session."],
      ["status", "Image tools status", "Show the current and default image modes."],
    ] as const).map(([action, title, description]) => ({
      id: `opencode-chatgpt-image.${action}`,
      title,
      description: `/images ${action}: ${description}`,
      group: "Images",
      palette: true,
      enabled: () => !disposed && currentSession() !== undefined,
      async run() {
        if (disposed) return
        const session = currentSession()
        if (!session) return
        const { id: sessionID, location: { directory } } = session
        try {
          await context.client.session.command({ sessionID, name: "images", text: action })
        } catch {
          if (disposed) return
          const current = currentSession()
          if (current?.id !== sessionID || current.location.directory !== directory) return
          context.ui.toast.show({
            title: "Images",
            message: action === "api"
              ? "Could not confirm paid API mode. Set or check apiKey in the image plugin options, then run /images status."
              : "Could not complete the image-tools command. Check /images status.",
            variant: "error",
          })
        }
      },
    })),
  }))
  return () => { disposed = true }
}
