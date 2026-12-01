# Development

## Commands

Use Node.js 24+ and npm. On Windows, `npm.cmd` avoids the PowerShell shim restriction.

```sh
npm ci --ignore-scripts
npm run check
npm run smoke
npm run smoke -- --api
npm pack --dry-run
```

`check` runs strict TypeScript checking and Node's test runner. Unit tests use synthetic credentials and injected HTTP responses. File-symlink tests skip when the OS does not grant symlink creation; directory-junction checks still run on Windows.

`smoke` uses a private OpenCode server, isolated user state, a synthetic chat provider, and a test-only image transport. `--api` exercises the paid-route contract without saving an OAuth credential. The harness distinguishes the registered tools from the one (or none) available in a model request. It checks session switching without reload, watched configuration changes, credential boundaries, and native-tool suppression. No real account credentials or paid providers are used. Set `OPENCODE_BIN` to the target executable if it is not discoverable; on Windows use `opencode.exe`, not a `.ps1` or `.cmd` shim. Pass a plugin directory after `--` to test a separately installed package: `npm run smoke -- /path/to/node_modules/opencode-chatgpt-image`. Test packaged TypeScript through OpenCode's runtime, not Node's native type stripping, which rejects TypeScript inside `node_modules`.

The package exports TypeScript source directly for OpenCode's plugin runtime. No build or install lifecycle script is required. OpenCode loads the server and TUI through `.` and `./tui` for both the named checkout and the installed package. The entrypoints, `src/`, `docs/`, README, package manifest, and license are packaged; test harnesses are not part of the plugin.

Use `npm ci` in the checkout to apply its lockfile and patched `cross-spawn` 7.x override. npm ignores a dependency's `overrides` when the tarball is installed inside another project. Add `"cross-spawn@7": "7.1.2"` to that project's root `overrides`, refresh its lockfile and check `npm ls cross-spawn` to enforce the [Windows fix](https://github.com/advisories/GHSA-ghv9-86vm-4v8m). This does not patch the OpenCode executable.

## Terminal regression

`scripts/tui-smoke.mjs` drives the target OpenCode TUI through a real PTY. The Windows test uses external `@lydell/node-pty` 1.2.0-beta.18 and `@xterm/headless` 6.0.0 modules; these are not plugin dependencies. Set `OPENCODE_TUI_TEST_MODULES` to an existing `node_modules` directory containing them. The harness does not install packages. Replace the placeholder below with that directory:

```powershell
$env:OPENCODE_TUI_TEST_MODULES = '<test-tools>/node_modules'
node scripts/tui-smoke.mjs
```

`OPENCODE_BIN` can select the executable. An optional positional plugin-directory argument tests a fresh installed package. The harness selects each mode and checks status through Ctrl+P while a draft is present, verifies draft retention and continued editing, and rejects model/image requests or transcript/inbox changes. It uses isolated synthetic configuration, cleans up its own processes/state, and saves terminal captures under ignored `output/tui-smoke/`.

## Live validation

**Get the account owner's approval first. This consumes subscription quota.** No public API fallback is available.

```sh
npm run smoke:live -- --approved
```

The live harness uses the managed OpenCode service and its active OpenAI login. It checks that the test checkout is the only active copy of this plugin at the temporary project before creating a session; a global registration for a different checkout can prevent this test. A restricted agent asks `openai/gpt-6-astra` for one generation and one reference edit and checks the resulting PNG files. The harness does not modify global configuration or restart the service. It retains the temporary project, images, and OpenCode sessions for inspection and prints the image paths. Stop on any failure; do not automatically retry an ambiguous request.

Successful generation establishes account/transport compatibility, not the identity of the serving image model. Actual image quality and whether an edit follows instructions require inspecting the images.

## Contracts

- `src/index.ts` removes the native `generate_image` registry entry and its former name `experimental_image_generate` before reading options. Valid configuration registers `chatgpt_image` and, only with a usable key, `openai_image`. Both are direct tools, not Code Mode entries. Each executor is permanently bound to its own billing route. Invalid options retain removal-only activation and emit a static warning instead of throwing and permitting stale-option rollback. Unload aborts plugin work; removal or failure to load can restore the native tool.
- `src/config.ts` parses `defaultMode` (omitted means `chatgpt`), optional `apiKey`, API parameter `defaults`, and `allowExternalReferences` (default true). API defaults apply whenever a session selects `api`, regardless of its starting mode. A missing or unusable optional key leaves API selection unavailable; if the default is `api`, it invalidates the configuration. Retired and unknown options are rejected rather than silently changing billing behavior.
- `src/session-mode.ts` uses an in-memory override per session. The `context`, `compaction`, and `generate` hooks remove inactive routes from the request's tool map. They also filter chronological tool additions in outgoing system messages so an earlier hook cannot re-advertise an inactive or denied image tool. They do not rewrite prior calls or results. The executor checks the current mode **at entry**, before credentials, approvals, or either transport, including on nested calls. An old request cannot start work on a route that is no longer selected. Once admitted, a call remains on its original route, even while waiting for permission; changing modes does not cancel it. Unload revokes stale callbacks and discards overrides. New and child sessions use the configured default.
- `src/toggle-rpc.ts` defines a status-only RPC event carrying `sessionID`, `mode`, and `defaultMode`; `tui.ts` subscribes and shows a toast only for the current session/location. There are no RPC methods or model-visible activation tools. Status events are live-only and do not mutate the transcript, inbox, or model context.
- `src/tui-commands.ts` registers session-only Ctrl+P actions for `chatgpt`, `api`, `off`, and `status`. They call the `images` server command with fixed arguments and the session displayed at invocation. They do not access the composer, synthesize key input, or add slash aliases. Plugin cleanup revokes captured callbacks; OpenCode disposes the keymap layer.
- Caller `null` clears the optional compression, moderation, fidelity and identity defaults before validation. It never appears on the wire; required/defaulted core controls still reject null. This lets callers change operation or format without inheriting incompatible optional settings.
- `src/api-tool.ts` implements API-mode permissions, bounded input uploads, local output preflight, generation/edit dispatch, and all returned attachments. API keys remain in the private execution closure, not the schema, tool inputs or result metadata. Partial batch writes are reported without deleting completed outputs.
- `src/openai.ts` calls only `api.openai.com/v1/images/generations` (JSON) or `images/edits` (multipart). It has no credential lookup, redirects or retries. All supplied authentication comes from plugin configuration. It expects the exact requested image count and format. Requests are limited to 200 MiB, response bodies to 256 MiB, decoded images to 32 MiB each.
- `src/tool.ts` validates arguments, resolves the invoking session's directory, checks permissions, orchestrates generation, and returns text plus native `type: "file"` image content. It never sets `output` without an output schema.
- `src/auth.ts` resolves only the active saved OpenAI OAuth connection through the host. Each invocation checks the Codex method and token-sharing markers, then rechecks the active account. A zero expiry means the issuer supplied no lifetime; a past nonzero expiry is rejected. OpenCode owns refresh and coordinates it by credential ID. The plugin does not cache tokens or share an account-selection result between calls.
- `src/codex.ts` makes one request to the fixed `chatgpt.com/backend-api/codex/images/generations` or `images/edits` endpoint. Redirects, alternate hosts, API keys, and automatic retries are disallowed. Request/response bodies are capped at 48 MiB; decoded PNG output at 32 MiB. PNG checks validate structure, not every pixel or CRC.
- `src/image-response.ts` allowlists reported settings and numeric usage. `ImageRequestError` carries category, phase, outcome, optional HTTP status and bounded retry timing in a sanitized message. Error JSON is capped at 64 KiB and only known codes/types affect classification. Raw provider error messages, causes and arbitrary metadata are discarded. Transport/response failures after dispatch remain ambiguous; retry timing is informational, never an automatic retry instruction.
- `src/files.ts` validates image bytes, resolves canonical output paths inside the session tree, reads bounded local references, and writes with exclusive creation. Failed writes remove only the newly created file if its identity still matches. Standard Node path checks cannot form a sandbox against hostile concurrent directory replacement.
- `src/references.ts` prepares attachment handles, local or HTTPS sources and authorizes each read/download. External local files are enabled by default and require external-directory and read permissions; `allowExternalReferences: false` restricts local inputs to the session tree. Remote downloads use bounded time/bytes and validate destinations and redirects without forwarding OpenAI authentication. Output confinement is independent of reference access.
- `src/attachments.ts` parses `attachment:<messageID>:<one-based file slot>` handles and resolves only user-message files returned by the invoking session's public `session.context`. After toggle filtering, request hooks append at most 32 image entries to the selected tool's description; the list contains handles, message-local image numbers and MIME, never image bytes, filenames or user text. Discovery has a five-second local wait limit; failure adds a static unavailable notice without blocking unrelated chat. Hidden tools do not trigger discovery. Each tool invocation lazily hydrates one active-context snapshot after the first attachment's `read` approval, with no cross-call or cross-session cache. Every selected handle is separately authorized. Original `source` URIs are metadata, never reopened. Decoding checks encoded and decoded byte limits, canonical base64, supported content and MIME agreement. Missing/compacted references fail without generation fallback. Pending inbox, unsent drafts, stashes and full pre-compaction history are not queried.

In subscription mode the request label is `gpt-image-2`, matching the Codex client contract. It is recorded as `requested_model`, never as proof of the effective model. `effective_model` remains `null` even if the backend returns an apparent model label. Size and quality are sent as `auto`. API mode forwards explicit model/size/quality under the public API contract; result metadata labels these as requested values rather than independently verified model identity.

Generation permissions use model IDs. Local read/edit checks include the host's location-relative, slash-normalized resource for internal paths and the canonical absolute path for compatibility. Link resolution must not drop either the requested-path deny or the canonical-target deny. A project sibling outside the session directory still needs external-reference approval even if OpenCode treats it as worktree-internal. Output authorization is tied to the preflight canonical target, not merely to any location inside the session. Resolved quality, size and count are approval metadata, not separate resource filters. Reference permissions precede each read; no image-generation request is dispatched until all inputs are authorized and loaded. Optional result `reported` and `usage` fields contain allowlisted validated provider values, never raw response objects. API request-wide usage is included once, not multiplied by batch count. Missing usage and effective model identity remain unknown; no dollar accounting is inferred.

SVG additionally requires explicit `svg_model`. The tool requests `openai_image` approval for both model IDs and includes the authoring model in approval/result metadata. Transport maps the scalar plugin control to JSON `svg: { model }`, never sends a top-level `svg_model`, and rejects it on other formats. The live API requires this field even though the published generation guide and OpenAPI schema omit it. `gpt-6-astra` is a verified authoring model, not a fallback or an exhaustive allowlist. Authoring-model charges are additional. Config can carry SVG-specific defaults; operation-specific validation requires the authoring model for SVG and null-clearing for other formats.

HTTP 400/422 failures use `invalid_request`. Bounded error-body parsing retains only known parameter names and validation codes, with a specific `svg.model` remediation. Raw error text, arbitrary codes, identifiers and headers remain suppressed. Server errors/timeouts retain ambiguous outcome and no retry. Live validation distinguishes provider rejection, provider execution failure and local output validation; synthetic success alone does not establish support for a feature.

Attachment read resources are exact `attachment:msg_...:1` strings, not filesystem paths. Wildcard `read` rules cover them; path-only rules do not. Approval to read an attachment is separate from generation/upload and output-write approval. Host hydration may materialize all active-context attachment bytes before plugin per-image validation; the public API does not provide a bounded per-attachment read on this plugin context. No plugin temporary files are needed. The synthetic host smoke submits inline attachments, obtains handles from the actual provider-facing tool description, verifies exact edit-upload bytes mixed with a local reference, and rejects a foreign-session handle. Unit tests cover limits, permission denial, missing/unsupported data, cancellation, manifest bounds and hidden-tool discovery.

Attachment discovery runs on primary and `generate` requests only. The toggle still filters the tool during compaction, but the compaction request receives no attachment list: its captured prefix may differ from the current session context.

Generation remains foreground. The plugin returns files on the original tool result; it does not import private services or simulate a durable job system.

Mask uploads preserve PNG bytes, including hidden RGB and transparent alpha, without normalization or inversion. The transport regression round-trips a transparent RGBA mask through actual multipart serialization for both 2.6 variants. A valid response may still contain a black-filled region instead of the requested edit. Guidance recommends markup when appropriate, but no automatic conversion, alternate transport/model, extra paid request, output compositing or semantic-success claim is introduced. Diagnose visual failures separately from upload correctness; HTTP 200 and structurally valid PNG bytes are not visual acceptance tests.

API mode defaults to `gpt-image-2.6-sunburst` with max quality and 3840x2160 output, and retains earlier model overrides. Both 2.6 aliases accept the existing quality range, markup and optional complexity. SVG and GIF are generation-only; SVG requires one output, neither allows compression, and frame controls require GIF. Optional new controls can be cleared with null. GIF duration rounds to 10 ms; frame sizes permit smaller areas than raster output, with multiples of 16 and a conservative 3840 edge cap. The numeric total animation pixel budget is not documented; server validation remains authoritative. No guessed dated model snapshots, retired DALL·E controls or streaming partials are accepted. The multipart edit contract omits moderation, so that field is rejected for edits. Input fidelity on 2.5/2.6 is unverified and rejected. Mask limits follow the stricter multipart reference (<4 MB), not the more permissive guide. These are explicit constraints, never silently dropped overrides. Server-side validation remains authoritative for reference/overlay alignment and actual transparent pixels.

`src/extra-formats.ts` validates returned SVG through the pinned `saxes` XML parser, using element/attribute allowlists, SVG namespace enforcement, no DTD/processing instructions, bounded nesting/node count, and local-only paint references. CSS, links, active content, embedded raster data and unknown features are rejected, not sanitized. UTF-8 decoding is strict. GIF validation walks the logical screen, color tables, extensions, image descriptors, LZW data sub-block boundaries and terminal trailer, bounding dimensions and 2–64 frames. Like existing raster checks it is structural, not a full pixel decoder. The existing 32 MiB per-result cap applies. New formats keep matching extensions, canonical output containment, exclusive writes, batch preflight, cancellation and zero retries. MIME is `image/svg+xml` or `image/gif`; host normalization may omit or transform previews. Synthetic saved-byte tests do not establish TUI animation or live backend acceptance.

Permission errors propagate unchanged. Session and attachment reads receive the call's abort signal; discovery uses its own five-second deadline and the plugin lifetime. Permission assertions and credential resolution lack a signal option, so a host refresh or existing permission request can outlive the tool. Late completion never starts another operation. Cancellation after dispatch cannot cancel remote billing. Checks before submission and saving use the last observed location; they are not atomic with the HTTP request or write. References can still change on disk between permission approval and reading; treat the workspace and local OS as trusted.

## Evidence and compatibility

The runtime dependency `@opencode/plugin` is pinned to 2.4.3. The synthetic server and TUI harnesses check their private host against that pin. Child-session checks wait for the child's completion report and the resulting parent turn before measuring whether `/images` sends a model request. Keep live services and test servers separate, and freeze source while installed-host tests run to avoid reload races.

- [V2 plugin API](https://opencode.ai/docs/build/plugins)
- [Pinned host credential resolution](https://github.com/anomalyco/opencode/blob/4e517ca4987fd57daffef1b47dd16c31c165b114/packages/core/src/integration.ts)
- [Pinned Codex image request](https://github.com/openai/codex/blob/166aed98544d2aa7500642604199ea5bbca3aa0f/codex-rs/ext/image-generation/src/tool.rs)
- [Images 2.5 availability](https://openai.com/index/introducing-chatgpt-images-2-5)
- [GPT Image 2.6 Sunburst](https://developers.openai.com/api/docs/models/gpt-image-2.6-sunburst)
- [GPT Image 2.6 controls](https://developers.openai.com/api/docs/guides/image-generation#gpt-image-26)
- [Unresolved subscription model selection](https://github.com/openai/codex/issues/43965)
- [Plan-sharing limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)
- [Public image generation reference](https://developers.openai.com/api/reference/resources/images/methods/generate)
- [Image size constraints](https://developers.openai.com/api/docs/guides/image-prompting)
- [Official Images API types](https://github.com/openai/openai-node/blob/master/src/resources/images.ts)
