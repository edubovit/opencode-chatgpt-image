import { spawnSync } from "node:child_process"
import { readFile, realpath, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { executable, pluginID, repository, tempDirectory } from "./smoke-host.ts"

if (!process.argv.includes("--approved")) {
  throw new Error("This test spends Codex subscription quota. Get account-owner approval, then run with --approved.")
}

const root = await realpath(repository)
const directory = await tempDirectory("chatgpt-image-live-")
await writeFile(join(directory, "opencode.json"), JSON.stringify({
  $schema: "https://opencode.ai/config.json",
  plugins: [pathToFileURL(root).href],
  agents: {
    "image-smoke": {
      mode: "primary",
      steps: 2,
      system: "Run exactly one authorized image smoke test. Call chatgpt_image once using the exact JSON supplied by the user. Do not use other tools, research, or retry. After the tool finishes or fails, report its outcome briefly. Never claim an effective image model or variant.",
      permissions: [
        { action: "*", resource: "*", effect: "deny" },
        { action: "chatgpt_image", resource: "*", effect: "allow" },
        { action: "read", resource: "generated.png", effect: "allow" },
        { action: "edit", resource: "generated.png", effect: "allow" },
        { action: "edit", resource: "edited.png", effect: "allow" },
        { action: "read", resource: directory.replaceAll("\\", "/") + "/**", effect: "allow" },
        { action: "edit", resource: directory.replaceAll("\\", "/") + "/**", effect: "allow" },
      ],
    },
  },
}, null, 2))

// CLI output and error objects can include credentials, prompts and image bytes.
function cli(stage: string, args: string[]) {
  const imageRun = args[0] === "run"
  const result = spawnSync(executable, args, {
    cwd: directory, windowsHide: true, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8",
    timeout: imageRun ? 360_000 : 30_000, maxBuffer: imageRun ? 100 * 1024 * 1024 : 1024 * 1024,
  })
  if (result.error || result.status !== 0) {
    const reason = result.error || result.status === null ? "did not complete" : `exited with code ${result.status}`
    throw new Error(`OpenCode ${stage} ${reason}. Live smoke stopped without retrying.`)
  }
  return result
}

function api(stage: string, args: string[]) {
  const { stdout } = cli(stage, ["api", ...args])
  try {
    return JSON.parse(stdout)
  } catch {
    throw new Error(`OpenCode ${stage} did not return valid JSON. Live smoke stopped.`)
  }
}

const activationDeadline = Date.now() + 30_000
while (true) {
  const catalog = api("plugin lookup", ["get", `/api/plugin?location[directory]=${encodeURIComponent(directory)}`])
  const matches = catalog.data?.filter((entry: { id?: string }) => entry.id === pluginID) ?? []
  const plugin = matches[0]
  if (plugin?.state?.status === "active") {
    const source = plugin.source?.type === "local" && await realpath(plugin.source.path).catch(() => undefined)
    if (matches.length !== 1 || (source !== root && source !== join(root, "index.ts"))) {
      throw new Error("A different or duplicate plugin is active. Live smoke stopped before creating a session.")
    }
    break
  }
  if (plugin?.state?.status === "failed" || Date.now() >= activationDeadline) {
    throw new Error("Plugin did not activate. Live smoke stopped before creating a session.")
  }
  await delay(250)
}

async function run(input: Record<string, unknown>): Promise<void> {
  const session = api("session creation", ["post", "/api/session", "--data", JSON.stringify({
    title: "ChatGPT image live smoke", location: { directory }, agent: "image-smoke", model: { providerID: "openai", id: "gpt-6-astra" },
  })])
  const sessionID: unknown = session.data?.id
  if (typeof sessionID !== "string" || !sessionID.startsWith("ses")) throw new Error("Live smoke session was not created.")
  cli("image mode selection", ["api", "post", `/api/session/${sessionID}/command`, "--data", JSON.stringify({ name: "images", text: "chatgpt" })])
  const args = ["run", "--session", sessionID, "--format", "json", "--agent", "image-smoke", "--model", "openai/gpt-6-astra", "--title", "ChatGPT image live smoke", "--auto", JSON.stringify(input)]
  const { status } = cli("image run", args)
  const output = resolve(directory, String(input.output_path))
  const image = await readFile(output).catch(() => undefined)
  if (!image) throw new Error("Live image test did not produce the expected output. No retry was attempted.")
  if (image.length < 24 || !image.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) throw new Error("Live output is not a PNG.")
  console.log(JSON.stringify({ output, bytes: image.length, width: image.readUInt32BE(16), height: image.readUInt32BE(20), exitCode: status }))
}

console.log(`Live test directory: ${directory}`)
await run({ prompt: "A simple blue ceramic cup on a plain white background, soft studio light, square composition, no text.", output_path: "generated.png" })
await run({ prompt: "Change only the cup color to red. Keep its shape, lighting, background, and composition unchanged.", output_path: "edited.png", reference_images: ["generated.png"] })
console.log("Live generation and reference-image editing completed. Effective model remains unverified.")
