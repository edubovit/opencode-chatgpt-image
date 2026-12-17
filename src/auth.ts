import type { Credential, Plugin } from "@opencode/plugin"
import type { CodexAuth } from "./codex.ts"
import { imageCancellation } from "./image-response.ts"

export type Connections = Pick<Plugin.Context["integration"]["connection"], "active" | "resolve">
export type CodexIntegration = Pick<Plugin.Context["integration"], "get"> & { connection: Connections }

const loginHelp = "Use an OpenAI Codex browser or device login in /connect where available. API keys, company identities, and Sign in with ChatGPT plan-sharing are not supported."
const legacyMethods = ["chatgpt-browser", "chatgpt-headless"]

async function selection(integration: CodexIntegration, signal: AbortSignal) {
  // An identity-managed integration can retain an active personal credential while hiding its login method.
  const [connection, { data }] = await Promise.all([
    integration.connection.active("openai"),
    integration.get({ integrationID: "openai" }, { signal }),
  ]).catch(() => {
    throw new Error(`Could not confirm the active OpenAI login. ${loginHelp}`)
  })
  if (signal.aborted) throw imageCancellation(signal, "local")
  if (connection?.type !== "credential" || connection.method !== "oauth" || connection.experimental?.identity !== undefined) return
  const offered = data.methods.flatMap(method => method.type === "oauth" && legacyMethods.includes(method.id) ? [method.id] : [])
  if (offered.length) return { connection, offered }
}

function checkAccess({ access, expires }: Credential.OAuth) {
  if (!access.trim() || /[\r\n]/.test(access) || !Number.isFinite(expires) || (expires !== 0 && expires <= Date.now())) {
    throw new Error(`OpenCode returned an empty or expired Codex credential. ${loginHelp}`)
  }
}

export async function prepareCodexAuth(integration: CodexIntegration, signal: AbortSignal): Promise<() => Promise<CodexAuth>> {
  const selected = await selection(integration, signal)
  if (!selected) throw new Error(loginHelp)

  const credential = await integration.connection.resolve(selected.connection).catch(() => {
    throw new Error(`OpenCode could not resolve or refresh the OpenAI credential. ${loginHelp}`)
  })
  if (
    credential?.type !== "oauth" ||
    !selected.offered.includes(credential.methodID) ||
    credential.metadata?.clientID !== undefined ||
    credential.metadata?.scopes !== undefined
  ) {
    throw new Error(loginHelp)
  }
  checkAccess(credential)
  const accountID = credential.metadata?.accountID
  if (accountID !== undefined && (typeof accountID !== "string" || !accountID.trim() || /[\r\n]/.test(accountID))) {
    throw new Error(`The Codex account metadata is invalid. ${loginHelp}`)
  }
  return async () => {
    const current = await selection(integration, signal)
    if (current?.connection.id !== selected.connection.id || !current.offered.includes(credential.methodID)) {
      throw new Error("The active OpenAI account changed. Run the image tool again with the intended account selected.")
    }
    checkAccess(credential)
    return {
      accessToken: credential.access,
      ...(typeof accountID === "string" ? { accountId: accountID } : {}),
    }
  }
}
