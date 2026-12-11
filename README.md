# OpenCode ChatGPT Image

Generate and edit images in OpenCode using either your ChatGPT subscription or the paid OpenAI Images API. Images are saved locally and returned as image attachments for native TUI previews.

## Install

Targets OpenCode 2.5.1. Use Node.js 24+ and npm for this checkout:

```sh
npm ci --ignore-scripts
```

On Windows PowerShell, use `npm.cmd` if execution policy blocks `npm.ps1`.

The repository deliberately contains no `opencode.json`. Register the checkout **once**, in your global OpenCode configuration or the consuming project's configuration. Preserve other plugin entries and permission rules. Relative paths below assume a sibling checkout and resolve from the configuration file. Valid configuration changes reload automatically.

## Select a mode for this session

| Command | Tool available to the agent | Billing |
| --- | --- | --- |
| `/images chatgpt` | `chatgpt_image` — uses the active Codex login | ChatGPT subscription allowance |
| `/images api` | `openai_image` — requires a configured `apiKey` | Paid OpenAI API |
| `/images off` | Neither image tool | No new image calls |
| `/images status` or `/images` | Report the current and default modes; no change | None |

`options.defaultMode` sets the starting mode: `"chatgpt"` (the default if omitted), `"api"`, or `"off"`. Each session has its own selection at the current OpenCode Location. New and child sessions use the configured default; reloading the plugin resets overrides. After moving a session, check `/images status`: the destination uses its own default or a previous selection for that session.

Switching modes does not generate an image, change permissions, or erase history. A call already executing, including one waiting for approval, stays on its original billing route unless cancelled. Calls never fall back to the other backend.

While drafting a prompt, press **Ctrl+P** and choose **Use ChatGPT subscription**, **Use paid OpenAI API**, **Disable image tools**, or **Image tools status** under **Images**. These actions preserve the draft. The TUI shows a session-local status notification; it does not insert a message or invoke a model.

**Upgrading:** remove both `mode` and `enabledByDefault` from the plugin options. If you previously used `enabledByDefault: false`, set `"defaultMode": "off"`; otherwise use your former mode. Keep `apiKey` if you want `/images api` available. Old options are rejected, not silently mapped to a billing route. Use an explicit mode instead of `/images on`.

While loaded, the plugin suppresses OpenCode's native `generate_image`, including in Code Mode, even with invalid configuration or `/images off`. To keep it disabled if the plugin fails to load or is removed, add `"-opencode.tool.image-generate"` to your existing `plugins` array. This does not disable providers, authentication, image reading, or previews.

### ChatGPT subscription

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "../opencode-chatgpt-image"
  ],
  "permissions": [
    { "action": "chatgpt_image", "resource": "*", "effect": "ask" }
  ]
}
```

Use `/connect` → **OpenAI** → **Codex browser (legacy)** or **Codex device code (legacy)**. OpenCode owns credential storage and refresh. Shared identities, **Sign in with ChatGPT** plan-sharing and API keys cannot be used for this route. The plugin checks the active account before submission and never searches inactive accounts for an alternative.

This is an unofficial integration with the private Codex backend. It can change without notice. The backend controls the image model, dimensions and quality; the plugin does not claim Flare/Sunburst selection or exact sizes. Generations consume your Codex allowance.

### Enable the paid API as a session choice

**API usage is billed separately from your ChatGPT subscription. The default 4K/max request favors quality, not cost. OpenAI describes resolutions above 3,686,400 pixels as experimental.**

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "../opencode-chatgpt-image",
      "options": {
        "defaultMode": "off",
        "apiKey": "{env:OPENAI_API_KEY}",
        "defaults": {
          "model": "gpt-image-2.6-sunburst",
          "quality": "max",
          "size": "3840x2160"
        }
      }
    }
  ],
  "permissions": [
    { "action": "chatgpt_image", "resource": "*", "effect": "ask" },
    { "action": "openai_image", "resource": "*", "effect": "ask" }
  ]
}
```

This example starts sessions with images off. Use `/images api` to select the paid route, or set `"defaultMode": "api"` to start there. Set `OPENAI_API_KEY` in the server environment so OpenCode can expand the placeholder. The plugin does not discover keys itself. A literal `options.apiKey` works, but do not commit it.

If no usable key is configured, `/images api` fails and leaves the current mode unchanged. Configuring `"defaultMode": "api"` **requires** a usable key at setup: otherwise both tools are disabled until the configuration is corrected. Selecting `chatgpt` does not check or change accounts; the host's Codex login is resolved only when the tool runs.

`options.defaults` accepts the API tool's generation parameters listed below. Caller arguments override these defaults; file paths and prompts are supplied per call. Configured `user` and `safety_identifier` values are sent to the Images API, not advertised to the chat model. In `chatgpt` mode, API defaults do not affect its limited tool.

Callers can pass `null` to clear optional configured `output_compression`, `moderation`, `input_fidelity`, `safety_identifier`, or `user` values. For example, clear `moderation` for editing or clear JPEG compression when changing output to PNG. Null is removed locally, not sent to OpenAI.

## Use

> Use chatgpt_image to generate a square blue ceramic cup. Save it to output/cup.png.

> Use openai_image to create a poster at the configured quality. Save it to output/poster.png, but override orientation to vertical.

> Use openai_image to change only the cup color to red, using output/cup.png as a reference. Save it to output/red-cup.png.

Both tools require `prompt` (1–32,000 characters) and `output_path`. Use absolute paths or paths relative to the session's **server-local Location directory**. The tools do not follow `cd` or paired machines and reject `~/` shorthand and workspace connectors. Output paths must stay inside the Location directory, including resolved symbolic links. Existing outputs are never overwritten. Generation stays in the foreground and returns image attachments directly.

Use the exact argument names. In particular, `reference_images` is an array. A typo such as `reference_image`, a null reference list or an invalid count stops the call before submission instead of silently generating from text or using a default batch size.

### Reference inputs

References accept local PNG/JPEG/WebP paths or public HTTPS image URLs. Each URL and redirect requires `webfetch` permission. A URL containing a query or wildcard is checked in full but is not offered as a saved approval. Downloads enforce byte and time limits and never forward OpenAI credentials. HTTP, URL credentials, private-network destinations, and unsafe redirects are rejected.

Local references outside the session directory are enabled by default, subject to `external_directory` and `read` permissions. Set `"allowExternalReferences": false` in the plugin's `options` to restrict local inputs to the session directory. This does not permit outside output paths. Masks and markup accept the same source forms, but must be PNG.

### Attached images

Attach or paste images into your message and describe how to use them. You do not need to save them in the project. With image tools enabled, the agent receives a compact list of attachment handles and can pass selected images directly to generation/editing. Attachments require `read` approval and count toward the same image-count and byte limits as file references.

For example: “Use the attached portraits to preserve my identity. Create five anime-style variations, keeping my glasses and hair.” In API mode the agent can use `n: 5` for variations of one prompt; distinct scene instructions need separate calls. Tool guidance tells the agent to select relevant references, state each image's role, and distinguish what to preserve from what to change.

Handles identify a source message and file slot, not a global `[Image 1]` label. The `reference_images` field lists up to 32 recent supported images matched to user messages in the current request. Repeated mentions can be deduplicated without renumbering the stored files. Drafts, stashes, other sessions, and attachments no longer in active context are not available. Missing references cause an error; reattach them if needed. PNG attachments can also serve as API masks or markup overlays. Attachment uploads use the bytes OpenCode stored, which it may have resized. They do not depend on `allowExternalReferences` or reopen the original source path or URL.

### `chatgpt_image` arguments

| Argument | Meaning |
| --- | --- |
| `prompt`, `output_path` | Required. Output must be a new `.png`. Put desired aspect ratio/style in the prompt. |
| `reference_images` | Up to five session attachment handles, local paths or HTTPS PNG/JPEG/WebP images, 10 MiB each. References select editing. |
| `background` | `opaque` (default) or `transparent`. |

One PNG per call. Combined encoded request limit: 48 MiB.

### `openai_image` arguments and defaults

Omitted arguments inherit configured defaults; omission does not clear a value. **Any reference image selects editing**, including identity/style photos for a new composition. Pass `"moderation": null` with references to clear generation-only defaults. `"auto"` is not equivalent to null. For other incompatible optional defaults, pass null as described below; core controls such as model, size and quality require compatible explicit values.

| Argument | Default / supported values |
| --- | --- |
| `model` | `gpt-image-2.6-sunburst`; also 2.6 Flare, 2.5 Sunburst/Flare and their dated snapshots, `gpt-image-2`, `gpt-image-1.5`, `gpt-image-1-mini`. |
| `quality` | `max`; `auto`, `low`, `medium`, `high`, `xhigh`, `max`. `xhigh`/`max` require 2.5 or 2.6. |
| `size` | `3840x2160` (horizontal); `auto` or `WIDTHxHEIGHT`, validated for the selected model. |
| `orientation` | Inferred from size; `auto`, `horizontal`, `vertical`, `square`. This is a convenience, not an API field. |
| `background` | `auto`; also `opaque`, `transparent`, subject to model/format support. |
| `n` | `1`; 1–10 outputs. Further files add `-2`, `-3`, etc. before the extension. |
| `output_format` | `png`; also `jpeg`, `webp`, `svg`, `gif`. SVG/GIF require 2.6 and no reference images. Output extension must match (`.jpg` or `.jpeg` for JPEG). |
| `complexity` | Unset (API default `high`); 2.6 only: `low`, `medium`, `high`. Use low for focused edits, higher for complex layouts. Separate from quality. |
| `svg_model` | Required for SVG: authoring language model, for example `gpt-6-astra`. Additional authoring charges and model permission apply. No implicit default. |
| `frame_count` | GIF only; 2–64. Unset uses API default 9. |
| `frame_duration_ms` | GIF only; 20–2000, rounded to nearest 10 ms. Unset uses API default 200. |
| `output_compression` | Unset; 0–100 for JPEG/WebP only. |
| `moderation` | Unset; `auto` or `low`, generation only. Not verified for multipart editing. |
| `safety_identifier` | Optional privacy-preserving end-user identifier, at most 128 characters. |
| `user` | Optional legacy end-user identifier. Prefer `safety_identifier`. |
| `input_fidelity` | Editing only: `high`/`low` on 1.5, `low` on mini. Rejected for 2/2.5/2.6, where support is absent or unverified. |
| `reference_images` | Up to 16 session attachment handles, local paths or HTTPS PNG/JPEG/WebP images, each less than 50,000,000 bytes. |
| `mask` | Optional PNG mask under 4,000,000 bytes; transparent pixels select edit regions in the first reference. |
| `markup` | Optional separate transparent PNG annotation overlay for 2.5/2.6 edits, under 50,000,000 bytes. Do not flatten it onto the source. Exclusive with `mask`. |

Masks/markup require reference images and must match the first reference's dimensions; the API validates overlay dimensions and transparency. Combined uploads are limited to 200 MiB.

Inspect edited images before accepting them. A successful response does not guarantee that masks were followed or unselected pixels preserved. Mask artifacts are not corrected by silently inverting the mask or retrying. Markup is an alternative for describing a localized change, not a guarantee of exact pixel preservation.

For localized 2.6 edits, prefer markup when an alpha mask is not specifically required. Native mask requests can return a black-filled edit region despite valid PNG/alpha input. Changing request encoding or increasing quality is not a dependable remedy. Native masks remain available; the plugin does not automatically convert them to markup, change models, or retry. The agent must explain a bad result rather than presenting HTTP success as a successful edit.

An explicit `defaults.model` overrides the built-in default; remove it or set `gpt-image-2.6-sunburst` to use 2.6. Model-specific permission rules must also allow the selected model. Subscription mode retains its backend-managed model and does not select Sunburst by name.

For iterative edits, use the latest accepted raster output first and add original identity/product references when needed. Describe the requested change and what must remain unchanged. The tool gives the agent this guidance; improved consistency is not a guarantee of exact preservation.

SVG and animated GIF are generation-only: no references, masks or markup, and no compression control. SVG requires `n: 1` and `svg_model: "gpt-6-astra"` (or another API-supported authoring model). SVG uses two billable models; `openai_image` permission must allow both the image model and the authoring model. For GIF, describe the motion and loop and explicitly choose `size: "auto"` unless you intend fixed frame dimensions; the configured 4K size otherwise still applies. Frame count, dimensions and `n` share an API-enforced pixel budget whose numeric limit is not published in the guide. Reduce them if rejected; the plugin does not retry automatically. Frame dimensions use multiples of 16 with a conservative 3840-pixel edge cap. The raster minimum pixel area does not apply to GIF frames.

SVG output is restricted to static shapes, paths, text, groups, gradients, clipping, masks and patterns with presentation attributes. Scripts, embedded raster images, external resources, stylesheets/inline style, entity declarations and unsupported elements are rejected, not silently stripped. A rejected response may still be billed. SVG/GIF files are saved and returned as attachments, but previews, animation and model-side viewing depend on OpenCode and the selected model. Neither format is accepted as an edit reference.

All new controls work in configured `defaults` or per call. Use `null` to clear inherited `complexity`, `frame_count`, `frame_duration_ms` or `svg_model` when changing models/formats. No complexity setting is forced automatically. Request errors expose allowlisted parameter names and API codes when available, never raw provider messages. A rejected request needs correction; a timeout or server failure has an unknown outcome and must not be retried automatically.

Horizontal/vertical orientation swaps dimensions when needed; square uses the shorter edge. An explicit caller `size` takes precedence over a configured orientation unless the caller also supplies `orientation`. `size: "auto"` cannot be combined with a fixed orientation.

The plugin uses the same conservative size validation for 2/2.5/2.6: dimensions must be divisible by 16, no edge may exceed 3840, aspect ratio must be at most 3:1, and pixel count must be 655,360–8,294,400. Older models accept only `auto`, `1024x1024`, `1536x1024`, or `1024x1536`. Switching to an older model may also require overriding the default quality and size; incompatible defaults are rejected, not silently downgraded. JPEG cannot be transparent.

Transport is nonstreaming: the tool returns final images, not partial previews. `stream`, `partial_images`, `response_format`, legacy DALL·E `style`, arbitrary endpoints, and caller-supplied API keys are not accepted. Describe visual style in the prompt.

## Safety and previews

- Prompts and reference images are uploaded to OpenAI. Generation approval uses `chatgpt_image` or `openai_image` with the requested model ID. Output writes separately require `edit`; inputs require `read` or `webfetch`. For local files the plugin checks OpenCode's slash-separated path relative to the session when internal, as well as the canonical absolute path. A deny on either applies. If your rules deny by default, allow both forms for the files you intend to use. Outputs are not redirected to a different canonical path after approval.
- To restrict a billing route, set permissions for its own tool. A rule for native `generate_image` does not cover these tools. Managed `tool.use` denials can target `chatgpt_image:*` or `openai_image:*`.
- Before submission the plugin checks all destinations again and rejects overlap with outputs already in progress in the same plugin instance. Another process can still create a file during generation; exclusive writes protect that file, but the request may already have incurred charges.
- **Allow always** for a local file proposes only its canonical absolute path. An explicit `ask` on the relative path can still prompt on later calls.
- Requests stop waiting after five minutes or cancellation. Remote work may still complete and incur allowance usage or API charges. Never automatically retry an ambiguous failure.
- API responses are capped at 256 MiB, decoded images at 32 MiB each. If a later file write fails, already saved images remain and their paths are reported.
- Results distinguish requested settings from validated provider-reported settings and token usage, when available. Missing usage is unknown, not zero. No dollar charge, subscription balance, or serving-model identity is inferred.
- Provider failures have sanitized categories and submission outcomes. A rejected request differs from an unknown outcome after submission; neither is automatically retried. Raw provider messages and metadata are not forwarded.
- Enable **Transcript images** in OpenCode's TUI settings for thumbnails. No separate viewer plugin is needed.

[Development and tests](docs/contributing/README.md) · [MIT license](LICENSE)
