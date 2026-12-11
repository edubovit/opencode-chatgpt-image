import type { Credential, Plugin } from "@opencode/plugin"
import type { CodexAuth } from "./codex.ts"
import { imageCancellation } from "./image-response.ts"

export type Connections = Pick<Plugin.Context["integration"]["connection"], "active" | "resolve">

const loginHelp = "Connect OpenAI with a Codex browser or device login in /connect. API keys, shared identity connections, and Sign in with ChatGPT plan-sharing are not supported."

function directOAuthConnection(connection: Awaited<ReturnType<Connections["active"]>>) {
  if (connection?.type !== "credential" || connection.method !== "oauth" || connection.experimental?.identity !== undefined) return
  return connection
}

function checkAccess({ access, expires }: Credential.OAuth) {
  if (!access.trim() || /[\r\n]/.test(access) || !Number.isFinite(expires) || (expires !== 0 && expires <= Date.now())) {
    throw new Error(`OpenCode returned an empty or expired Codex credential. ${loginHelp}`)
  }
}

export async function prepareCodexAuth(connections: Connections, signal: AbortSignal): Promise<() => Promise<CodexAuth>> {
  const active = await connections.active("openai").catch(() => {
    throw new Error(`Could not read the active OpenAI connection. ${loginHelp}`)
  })
  if (signal.aborted) throw imageCancellation(signal, "local")
  const connection = directOAuthConnection(active)
  if (!connection) throw new Error(loginHelp)
  const selectedID = connection.id

  const credential = await connections.resolve(connection).catch(() => {
    throw new Error(`OpenCode could not resolve or refresh the OpenAI credential. ${loginHelp}`)
  })
  if (
    credential?.type !== "oauth" ||
    !["chatgpt-browser", "chatgpt-headless"].includes(credential.methodID) ||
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
    const current = await connections.active("openai").catch(() => {
      throw new Error("Could not confirm the active OpenAI account. No image request was sent.")
    })
    if (directOAuthConnection(current)?.id !== selectedID) {
      throw new Error("The active OpenAI account changed. Run the image tool again with the intended account selected.")
    }
    checkAccess(credential)
    return {
      accessToken: credential.access,
      ...(typeof accountID === "string" ? { accountId: accountID } : {}),
    }
  }
}
