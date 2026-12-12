# Developing the image plugin

Use Node.js 24+ and the OpenCode version pinned in `package.json` (2.5.1). On Windows, use `npm.cmd` if PowerShell blocks the npm script shim.

```sh
npm ci --ignore-scripts
npm run check
npm run smoke
npm run smoke -- --api
npm pack --dry-run
```

`check` runs strict TypeScript checking and Node's tests. File-symlink tests skip where creation is unavailable. Windows directory-junction tests still run. The plugin exports TypeScript directly for OpenCode. There is no separate build, lint or formatting command.

## What to run

| Change | Focused check |
| --- | --- |
| Options, arguments or output formats | `node --test tests/config.test.ts tests/extra-formats.test.ts` |
| Registration, session modes or provider-visible tools | `node --test tests/plugin.test.ts tests/session-mode.test.ts tests/mode-provider.test.ts` |
| Approval, billing, cancellation or output | `node --test tests/tool-workflow.test.ts tests/tool.test.ts tests/api-tool.test.ts tests/auth.test.ts` |
| Files, URLs or submitted media | `node --test tests/files.test.ts tests/references.test.ts tests/attachments.test.ts` |
| HTTP or image validation | `node --test tests/image-transport.test.ts tests/image-response.test.ts tests/openai.test.ts tests/codex.test.ts` |
| Palette or notifications | `node --test tests/tui-commands.test.ts tests/toggle-rpc.test.ts` and the [terminal check](#terminal-check) |

### Isolated hosts

Both `smoke` commands run an installed OpenCode executable with temporary user state, a loopback chat provider and a test-only image network fixture. Set `OPENCODE_BIN` to the executable if needed. On Windows use `opencode.exe`, not a shell shim. Keep the checkout stable while testing: OpenCode watches plugin files and configuration.

- `scripts/smoke.ts` runs the scenarios. The default run exercises both billing routes with different synthetic credentials. `--api` runs without saved OAuth credentials and checks that a missing Codex login cannot trigger paid fallback.
- `scripts/smoke-host.ts` owns the private server, isolated environment, event stream and cleanup. `scripts/smoke-provider.ts` produces synthetic model turns. `scripts/smoke-sessions.ts` drives sessions and checks stored results, commands and tool visibility.
- `tests/fixtures/network/index.ts` intercepts image requests in the private host. Assert the exact endpoint, credentials, number of attempts, saved bytes and immediate model continuation. A tool error alone does not establish that no request was submitted.

### Terminal check

Supply a separate `node_modules` directory containing `@lydell/node-pty` 1.2.0-beta.18 and `@xterm/headless` 6.0.0. The harness does not install these packages. For example, in PowerShell:

```powershell
$env:OPENCODE_TUI_TEST_MODULES = '<test-tools>/node_modules'
node scripts/tui-smoke.mjs
```

This drives an actual TUI through a PTY. It changes modes and checks status while a draft is open, drops the TUI event stream, then checks notifications after reconnect. The draft must remain editable, with no model requests, new credentials or transcript changes. Captures go to ignored `output/tui-smoke/`. This tests terminal interaction, not image rendering.

### Packaging and upgrades

`npm pack` includes both entry points, `src/`, the manifest, docs and license. Install the tarball into an empty temporary project with `npm install --ignore-scripts <tarball>`. Pass its installed plugin directory to the same checks from this checkout:

```sh
node scripts/smoke.ts <plugin-directory>
node scripts/smoke.ts --api <plugin-directory>
node scripts/tui-smoke.mjs <plugin-directory>
```

Use OpenCode to load the installed package. Node's built-in TypeScript stripping excludes code inside `node_modules`. For SDK upgrades, keep the offline compiler dependency `@opencode/ai` at the plugin SDK version and `effect` at the version those packages use. Check `npm audit`, installation from the lockfile, both source and tarball smokes, and the actual native tool name in the target release.

### Live subscription check

**Only with explicit account-owner approval:** `npm run smoke:live -- --approved` spends Codex allowance and uses the managed service. It requires the development checkout to be the only active registration at the test Location. Another global registration can prevent the run. The harness creates a temporary project and asks `openai/gpt-6-astra` for one PNG and one reference edit. It leaves the sessions and files for inspection and stops on failure. Never retry an ambiguous submission automatically. Check the images visually; a valid file does not establish edit quality or the serving model.

## Runtime contracts

### Activation and visibility

1. `index.ts` removes native `generate_image` and its former name `experimental_image_generate` before validating options. `execute.before` also vetoes native calls captured earlier that have not started. Already-running native jobs are unaffected. Invalid configuration keeps suppression active without throwing from setup: a thrown error can restore the old activation and billing settings.
2. `src/session-mode.ts` owns the Location's in-memory session overrides, `/images` and the execution gate. A usable key adds the paid executor to the registry. A model sees only the selected tool if the host offers it. Captured or nested calls must pass the **current** mode check at entry. Later switches do not reroute admitted work. Plugin unload cancels work and clears overrides.
3. `src/tool-catalog.ts` filters `context`, `generate` and `compaction` requests, including chronological tool additions and flattened namespace collisions. Keep existing calls, results and unrelated tools. Test both Chat Completions and Responses: they encode declarations differently.
4. The registry accepts a raw object so [host input repair](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/core/src/plugin/tool-input-repair.ts#L159-L188) cannot drop misspelled arguments or optional nulls. The request hook replaces only that placeholder with the selected strict schema. Never restore an absent definition or widen an earlier restriction. Executors validate independently.
5. `tui.ts` binds the session-only palette actions and status notifications. Actions call the existing server command without editing the composer. `src/toggle-rpc.ts` uses the reconnecting TUI data bus and filters events by current session and cached directory. The status event contains only `sessionID`, `mode` and `defaultMode`. Missed notifications are not replayed.

### One foreground call

- `src/config.ts` validates deployment options. `src/api-parameters.ts` merges and validates model controls. Defaults must be compatible at setup; operation-specific constraints apply after caller overrides. Only optional controls can be removed with `null`. `src/tool-input.ts` defines the agent-facing schema and parses arguments. Keep credentials and configured identity values out of the model context.
- `src/tool.ts` checks the invoking session's server-local directory and project, resolves all targets, asks for model and output approval, then reads authorized inputs. Reject workspace connectors before file access. Check the Location after progress and before each save. These are last-observed checks, not atomic with the provider or filesystem.
- Subscription only: `src/auth.ts` resolves the active, direct `chatgpt-browser` or `chatgpt-headless` OAuth credential via OpenCode. Reject shared identities and plan-sharing markers. The host owns refresh; expiry `0` means no issuer lifetime. Reconfirm credential ID and expiry between the last two Location checks. Never search inactive accounts. API mode uses only the configured key.
- Both routes reserve the full batch before dispatch. `src/files.ts` rechecks the approved canonical targets, creates files exclusively and removes a failed partial write only if its identity still matches. Reservations cover concurrent calls sharing the module, not other processes or reloads. Filesystem checks assume a trusted local machine; they cannot eliminate concurrent directory replacement races.
- The tool result contains text, data-URI file attachments and metadata. No `output` field is set without an output schema. Keep requested settings separate from allowlisted provider reports and count aggregate usage once per request.

### Reference sources

`src/references.ts` separates approval from access. File rules cover requested and canonical paths. Check both external parent aliases, even for a worktree sibling. Propose only safe canonical paths for saved file approvals. `src/remote-reference.ts` requires approval before DNS at each hop, checks all answers, pins a public address and verifies TLS for the original hostname. Allow five redirects and 30 seconds total after initial approval. Do not copy provider headers to downloads.

`src/attachments.ts` matches visible user media against stored message ID, MIME and exact base64. [Repeated mentions can be deduplicated](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/core/src/session/runner/to-llm-message.ts#L101-L120); the handle `attachment:<messageID>:<one-based file slot>` must retain the stored slot. Put the newest 32 matches in the `reference_images` field because [some providers truncate the top-level description](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/core/src/plugin/provider/claude-agent/tools/names.ts#L20-L29).

Skip discovery if the tool or visible media is absent. Never enrich compaction: it may summarize an earlier prefix. Discovery has a five-second deadline. Execution separately requires `read` approval for each selected handle, then lazily loads one active-context snapshot per call. OpenCode can hydrate all active attachments before individual size checks. Do not reopen source URIs or replace unavailable inputs with a text-only request.

### Provider boundaries

| Module | Request contract |
| --- | --- |
| `src/codex.ts` | `chatgpt.com/backend-api/codex/images/{generations,edits}`. JSON; data URLs for edits. Requests `gpt-image-2`, automatic quality and size. Returns the first PNG and `effective_model: null`. 48 MiB request and response limits. |
| `src/openai.ts` | `api.openai.com/v1/images/{generations,edits}`. JSON generation or ordered `image[]` multipart edits. Preserve mask bytes and let FormData set the boundary. Map `svg_model` to `svg.model`. Check exact output count and format. 200 MiB uploads and parameters; 256 MiB responses. |

`src/image-transport.ts` sends one POST and disallows redirects. `src/image-response.ts` bounds streamed bodies, validates canonical base64 before decoding (32 MiB per result), and exposes only known error fields from at most 64 KiB of error JSON. Never forward raw errors, tokens, headers or prompts. Distinguish local rejection, provider rejection and ambiguous completion. Retry delays are informational.

Image validation checks structure, not every pixel or checksum. SVG parsing uses `saxes` with a static allowlist, strict UTF-8, no DTD or external content, and bounds on depth and node count. GIF checks frame and block boundaries. The API remains responsible for overlay alignment, mask interpretation and the animation pixel budget.

Host session reads receive abort signals. Permission and credential operations can outlive a cancelled wait; late completion must not start another action. A user stop after dispatch should record an ambiguous outcome, make one attempt and leave no partial output. Local cancellation cannot prove that billing stopped.

## References

- [OpenCode plugins](https://opencode.ai/docs/build/plugins) · [2.5.1 credential resolution](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/core/src/integration.ts)
- [Codex image requests](https://github.com/openai/codex/blob/166aed98544d2aa7500642604199ea5bbca3aa0f/codex-rs/ext/image-generation/src/tool.rs) · [Subscription model selection](https://github.com/openai/codex/issues/43965) · [Plan-sharing limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)
- [Images API](https://developers.openai.com/api/reference/resources/images/methods/generate) · [GPT Image 2.6 controls](https://developers.openai.com/api/docs/guides/image-generation#gpt-image-26) · [Image sizes](https://developers.openai.com/api/docs/guides/image-prompting)
