# OpenCode ChatGPT Image

Generate and edit images in an OpenCode session. Choose **ChatGPT subscription**, **paid OpenAI API**, or **off**. The plugin saves new files in the session directory and returns them as attachments. It never switches billing routes or retries a request automatically.

| | ChatGPT subscription | OpenAI Images API |
| --- | --- | --- |
| Select in the session | `/images chatgpt` | `/images api` |
| Agent tool | `chatgpt_image` | `openai_image` |
| Requires | Active legacy Codex login | Configured API key |
| Output per call | One PNG | 1–10 PNG, JPEG, WebP or animated GIF files, or one static SVG |
| Reference images | Up to 5, at most 10 MiB each | Up to 16, each under 50 MB |
| Controls | Prompt and background | [Model, size, quality, overlays and more](#api-controls) |

## Install

This checkout targets **OpenCode 2.6.0**. With Node.js 24+ and npm installed, run:

```sh
git clone https://github.com/edubovit/opencode-chatgpt-image.git
cd opencode-chatgpt-image
npm ci --omit=dev --ignore-scripts
```

In PowerShell, use `npm.cmd` if your execution policy blocks `npm.ps1`.

Choose **one** example below. Merge it into your global or project `opencode.json` or `opencode.jsonc`, keeping other plugins and permissions. Register the checkout only once. The sample path assumes the plugin is a sibling of the directory containing the config file. Adjust it to point to the checkout directory. OpenCode reloads configuration changes automatically.

### Subscription only

In `/connect`, choose **OpenAI** and sign in with **Codex browser (legacy)** or **Codex device code (legacy)**. OpenCode manages the login and refreshes it. A company identity can hide these options while an older personal login remains saved. The plugin refuses to use that login when its method is unavailable. Shared identities, **Sign in with ChatGPT** plan sharing, and API keys do not work on this route.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["../opencode-chatgpt-image"],
  "permissions": [
    { "action": "chatgpt_image", "resource": "*", "effect": "ask" }
  ]
}
```

This starts each session in `chatgpt` mode. Images consume your Codex allowance. This unofficial integration uses a private backend that can change. It chooses the effective model, size and quality. Describe the aspect ratio and style in your prompt; you cannot select Sunburst or Flare here.

### Enable the paid API

**API requests are billed separately from ChatGPT.** The built-in API defaults request 4K at maximum quality. To start with images off and choose the billing route each time, set `OPENAI_API_KEY` in the OpenCode server environment and use:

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

OpenCode expands the environment placeholder. The plugin uses only `options.apiKey` for API calls. Keep literal keys out of version control. You can use the paid route without a Codex login.

| Plugin option | Behavior |
| --- | --- |
| `defaultMode` | `chatgpt` if omitted. Also accepts `api` or `off`. |
| `apiKey` | Enables `/images api` in any starting mode. If missing or unusable, that command leaves the current mode unchanged. Required at setup for `defaultMode: "api"`. |
| `defaults` | [API controls](#api-controls) to apply when omitted from a call. Never applies to the subscription tool. |
| `allowExternalReferences` | `true` by default. Set to `false` to limit local inputs to the session directory. |

Invalid configuration disables both tools and `/images` until corrected. **Upgrading from the old options?** Remove `mode` and `enabledByDefault`. Use `defaultMode: "off"` if you previously disabled images by default; otherwise set `defaultMode` to your previous mode. Replace `/images on` with an explicit billing choice.

## Use in a session

1. Run `/images status` (or `/images`) to see the current and default modes. Run `/images chatgpt`, `/images api`, or `/images off` to change this session.
2. Ask for the image and give it a **new output path**. For example:

   > Create a square illustration of a blue ceramic cup on ivory paper. Save it to `output/cup.png`.

   > Use `output/cup.png` as the first reference. Change only the blue glaze to red. Preserve the handle, lighting and framing. Save it to `output/red-cup.png`.

3. Review any permission prompts. The tool runs in the foreground. Enable **Transcript images** in the TUI settings to see thumbnails.

In an existing session, **Ctrl+P → Images** offers **Use ChatGPT subscription**, **Use paid OpenAI API**, **Disable image tools**, and **Image tools status** without submitting or clearing a draft. Status notifications are live and do not add chat messages.

Switching affects new calls. A call already executing, even one waiting for approval, stays on its original route. Use OpenCode's stop action to cancel. New and child sessions start with the configured default. Reloading the plugin or its Location clears overrides and cancels outstanding plugin work. After moving a session, check `/images status`: the destination Location may have its own previous selection.

### How this fits with OpenCode 2.6

OpenCode's native `generate_image` now accepts 16 references, `aspect` and `resolution`, and saves multiple returned images. This plugin provides explicit per-session billing, a single foreground request, model-specific edit and output controls, and exclusive writes. Use `size` and `orientation` on the API route. Describe the composition in the prompt on the subscription route.

While loaded, the plugin hides `generate_image` even when off or misconfigured. Its own tools must be called directly; calls inside Code Mode's `execute` are rejected. To use the native generator and its background jobs, remove the plugin registration. To keep native generation disabled independently, add `"-opencode.tool.image-generate"` to the existing `plugins` array.

### Files and references

Both tools require `prompt` (1–32,000 characters) and `output_path`. Use absolute paths or paths relative to the session's **server-local Location directory**. The tools do not follow `cd`, `~/`, paired machines or workspace connectors. Outputs must stay inside that directory, including through symbolic links. Existing files are never overwritten.

Any nonempty `reference_images` array selects editing, even if the references supply only identity or style. Mix these sources in the order you want:

- **Chat attachments:** Paste or attach PNG, JPEG or WebP images to a message. The agent can use exact `attachment:` handles from the tool's `reference_images` description. It lists up to 32 recent matches from the active request. Handles refer to stored message/file slots, not `[Image N]` labels. OpenCode may resize uploads. Reattach missing images; drafts, stashes, other sessions and compacted-away files are unavailable.
- **Local files:** Use PNG, JPEG or WebP paths. External files require `allowExternalReferences` and additional permission. This option does not change where outputs can be saved.
- **Public HTTPS URLs:** Each URL and redirect needs `webfetch` permission. Downloads reject credentials, HTTP, private addresses and unsafe redirects. Query strings and wildcard URLs are checked in full but are not proposed as saved approvals.

With OpenCode's optional `experimental.media_blob`, enable the desired image mode **before attaching** images. The plugin matches visible media to recent uploads in memory. Reattach images after a plugin reload or if a handle is missing. With `experimental.session_asset`, OpenCode indexes returned images as tool attachments.

For revisions, start with the latest accepted raster result. Identify the role of each additional image by upload order and say what to preserve. For example: “Use image 1 for the portrait, image 2 for the lighting. Keep my glasses and hair. Make five variations of the same scene.” API `n` produces variations of **one** prompt. Use separate calls for distinct scenes.

The subscription tool has one more argument: `background` (`opaque` by default, or `transparent`). Its encoded request must fit in 48 MiB.

## API controls

Set `options.defaults.moderation` in `opencode.json` to `"low"` (the plugin default) or `"auto"`. The plugin sends this setting on every OpenAI API generation and edit. Tool calls cannot override or clear it. The ChatGPT subscription route is unchanged.

Pass the controls below per call or under `options.defaults`. Omitting a field inherits its configured value. The plugin removes explicit nulls locally for optional fields and rejects incompatible settings before submission.

| Control | Default and choices |
| --- | --- |
| `model` | `gpt-image-2.6-sunburst`. Also `gpt-image-2.6-flare`, both 2.5 variants and their `-2026-09-08` snapshots, `gpt-image-2`, `gpt-image-1.5`, `gpt-image-1-mini`. |
| `quality` | `max`. Also `auto`, `low`, `medium`, `high`, `xhigh`. `xhigh` and `max` require 2.5 or 2.6. |
| `size` | `3840x2160`. Use `auto` or `WIDTHxHEIGHT` within the limits below. |
| `orientation` | `auto` preserves the size. `horizontal` and `vertical` swap edges as needed; `square` uses the shorter edge. A caller's explicit `size` takes precedence over configured orientation unless the caller also sets `orientation`. A fixed orientation requires concrete dimensions. |
| `background` | `auto`, `opaque` or `transparent`. JPEG cannot be transparent. |
| `n` | `1`, range 1–10. The first file uses `output_path`; subsequent files add `-2`, `-3`, etc. before the extension. |
| `output_format` | `png`, `jpeg`, `webp`, `svg` or `gif`. Match the extension; JPEG permits `.jpg` or `.jpeg`. |

For 2/2.5/2.6 raster images, both edges must be multiples of 16, at most 3840. Aspect ratio is at most 3:1 and area is 655,360–8,294,400 pixels. Above 3,686,400 pixels is experimental. Older models require `auto`, `1024x1024`, `1536x1024` or `1024x1536`. Override both size and quality when necessary; the plugin never silently downgrades them.

| Optional control (clear with `null`) | When to use it |
| --- | --- |
| `complexity` | 2.6 planning effort: `low` for focused edits, `medium` or `high` for complex layouts. The API defaults to `high`. Independent of rendering quality. |
| `output_compression` | JPEG/WebP only, 0–100. |
| `input_fidelity` | Edits only: `high` or `low` on 1.5, `low` on Mini. |
| `safety_identifier`, `user` | Prefer a privacy-preserving `safety_identifier` (up to 128 characters) over legacy `user`. Configured values go to the Images API and are hidden from the chat model. |
| `svg_model` | Required for SVG only. Authoring model ID, e.g. `gpt-6-astra`. |
| `frame_count` | GIF only, 2–64 frames. API default 9. |
| `frame_duration_ms` | GIF only, 20–2000 ms rounded to the nearest 10 ms. API default 200 ms. |

### Edit part of an image

Supply **one** of these PNG inputs per call using a handle, path or HTTPS URL. Match the first reference's dimensions after orientation. The API checks alignment and transparency. Total API uploads and parameters must fit in 200 MiB.

- `markup`: a separate transparent annotation layer under 50 MB, for 2.5 or 2.6. Prefer it for localized 2.6 edits when an alpha mask is unnecessary.
- `mask`: a PNG under 4 MB. Transparent pixels select the edit region. On 2.6, even a valid mask can produce a black-filled region. Inspect the result. The plugin never inverts masks, converts them to markup or retries a bad edit.

Neither method guarantees exact pixel preservation.

### SVG and animated GIF

Both require 2.6 generation without references, masks, markup or compression. Neither is an edit input.

- **SVG:** Set `n: 1` and `svg_model`. Both the image and authoring model incur charges and require model permission. The plugin accepts a static SVG subset and rejects scripts, external resources, embedded raster images, styles and unsupported XML. A rejected result may still be billed.
- **GIF:** Describe motion and looping. Set `size: "auto"` unless you want explicit frame dimensions; the 4K default otherwise applies. Fixed edges must be multiples of 16 and at most 3840. The API limits the combined pixels across dimensions, frames and `n`.

The saved files contain the full results. Preview support, animation and model-side viewing depend on OpenCode and the selected model. The plugin returns final images only; streaming, partial previews, `response_format`, legacy `style`, arbitrary endpoints and per-call keys are unsupported.

## Approvals and failures

- Prompts and approved references go to OpenAI. `chatgpt_image` and `openai_image` use model IDs as permission resources. Rules can allow requests without a prompt. Native `generate_image` rules and provider catalog filters do not govern these direct HTTP calls. Managed `tool.use` policies can target `chatgpt_image:*` or `openai_image:*`.
- Writes require `edit`. Local inputs and attachment handles require `read`; external files also require `external_directory`. For local files, a deny on the requested or resolved path applies. With deny-by-default rules, allow both the Location-relative and canonical absolute forms. **Allow always** proposes the canonical path only, so a relative `ask` rule may still prompt.
- The plugin checks and reserves all output paths before submission. A separate process can still create a file during generation. If a batch fails while saving, completed files remain and the error lists them.
- Requests have a five-minute deadline. After submission, stopping, timing out or encountering a server or save failure may still cost quota or money. **Check saved files and provider usage before requesting another generation.**
- Results separate requested settings from provider-reported settings and token counts. Missing usage is unknown. The plugin does not estimate charges, remaining allowance or the actual serving model.

[Development and tests](docs/contributing/README.md) · [MIT license](LICENSE)
