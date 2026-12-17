import { Plugin } from '@opencode/plugin';
import { runPromise } from 'effect/Effect';
import { gifFixture, svgFixture } from '../formats.ts';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
const endpoints = new Set([
  'https://chatgpt.com/backend-api/codex/images/generations',
  'https://chatgpt.com/backend-api/codex/images/edits',
  'https://api.openai.com/v1/images/generations',
  'https://api.openai.com/v1/images/edits',
]);

export default Plugin.define({
  id: 'synthetic-image-network',
  async setup(ctx) {
    const origin = String(ctx.options.origin);
    const apiKey = String(ctx.options.token);
    const oauthToken = ctx.options.oauthToken;
    const account = String(ctx.options.account);
    const attachmentPNGs = ctx.options.attachmentPNGs;
    const expectedImages = Array.isArray(attachmentPNGs) ? [...attachmentPNGs, PNG] : [];
    if (new URL(origin).hostname !== '127.0.0.1' || !apiKey.startsWith('synthetic-') || !account.startsWith('synthetic-')
      || (oauthToken !== undefined && (typeof oauthToken !== 'string' || !oauthToken.startsWith('synthetic-') || oauthToken === apiKey))) {
      throw new Error('Invalid synthetic network fixture configuration.');
    }
    const original = globalThis.fetch;
    const notify = async (value: Record<string, unknown>) => {
      const response = await original(`${origin}/image-event`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value),
        signal: AbortSignal.timeout(5000), redirect: 'error',
      });
      if (!response.ok) throw new Error('Synthetic event collection failed.');
    };
    const shim: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (endpoints.has(url)) {
        const api = url.startsWith('https://api.openai.com/');
        const mode = api ? 'api' : 'chatgpt';
        await notify({ operation: 'backend-attempt', mode });
        const headers = new Headers(init?.headers);
        const token = api ? apiKey : oauthToken;
        if (!token || headers.get('authorization') !== `Bearer ${token}`
          || init?.redirect !== 'error' || init?.method !== 'POST'
          || (api ? headers.has('chatgpt-account-id') || headers.has('originator')
            : headers.get('chatgpt-account-id') !== account || headers.get('originator') !== 'opencode')) {
          throw new Error('Synthetic image request contract failed.');
        }
        const edit = url.endsWith('/edits');
        let request: Record<string, unknown>;
        let references: number;
        if (api && edit) {
          if (!(init.body instanceof FormData) || headers.has('content-type')) throw new Error('API edits must use multipart with an automatic boundary.');
          const uploads = init.body.getAll('image[]');
          references = uploads.length;
          if (references !== 3) throw new Error('API edit reference count failed.');
          for (const [index, image] of uploads.entries()) {
            if (!(image instanceof File) || image.type !== 'image/png' || image.name !== ['attachment-1.png', 'attachment-3.png', 'generate.png'][index]
              || Buffer.from(await image.arrayBuffer()).toString('base64') !== expectedImages[index]) throw new Error('API edit upload failed.');
          }
          request = Object.fromEntries([...init.body].filter(([name]) => name !== 'image[]'));
        } else {
          if (api && headers.get('content-type') !== 'application/json') throw new Error('API generation must use JSON.');
          request = JSON.parse(String(init.body)) as Record<string, unknown>;
          const images = request.images as { image_url: string }[] | undefined;
          references = images?.length ?? 0;
          if (images?.some((image, index) => image.image_url !== `data:image/png;base64,${expectedImages[index]}`)) throw new Error('ChatGPT edit upload failed.');
        }
        const batch = api && !edit && request.prompt === 'synthetic batch';
        if (api) {
          const extra = request.output_format === 'svg' || request.output_format === 'gif';
          if (request.model !== 'gpt-image-2.6-sunburst' || request.quality !== 'max' || request.size !== (extra ? 'auto' : '3840x2160')
            || (!extra && request.output_format !== 'png') || Number(request.n) !== (batch ? 2 : 1) || 'stream' in request || 'orientation' in request
            || request.background !== (edit ? 'transparent' : 'auto')) throw new Error('Synthetic API image request fields failed.');
          if ((extra || edit) && request.complexity !== 'low') throw new Error('Complexity not forwarded.');
          if (edit ? 'moderation' in request : request.moderation !== 'low') throw new Error('Generation-only default was not preserved or cleared correctly.');
          if (request.output_format === 'svg' && JSON.stringify(request.svg) !== JSON.stringify({ model: 'gpt-6-astra' })) throw new Error('SVG requires svg.model.');
          if ('svg_model' in request) throw new Error('Plugin-only svg_model must not be sent verbatim.');
          if (request.output_format === 'gif' && (Number(request.frame_count) !== 2 || Number(request.frame_duration_ms) !== 200)) throw new Error('Frame controls not forwarded.');
        } else if (request.model !== 'gpt-image-2' || request.quality !== 'auto' || request.size !== 'auto' || 'moderation' in request) {
          throw new Error('Synthetic ChatGPT image request fields failed.');
        }
        await notify({ operation: edit ? 'edit' : 'generate', mode, references, background: request.background });
        if (request.prompt === 'synthetic rejection') {
          return Response.json({ error: { type: 'invalid_request_error' } }, { status: 400 });
        }
        if (request.prompt === 'synthetic cancellation') {
          return new Response(new ReadableStream<Uint8Array>({
            pull() { return notify({ operation: 'awaiting-cancel' }); },
            cancel() { return notify({ operation: 'cancelled' }); },
          }, { highWaterMark: 0 }));
        }
        if (request.prompt === 'synthetic inflight') {
          const released = await original(`${origin}/image-release`, { signal: init?.signal, redirect: 'error' });
          if (!released.ok) throw new Error('Synthetic running image was not released.');
        }
        const image = request.output_format === 'svg' ? svgFixture.toString('base64') : request.output_format === 'gif' ? gifFixture.toString('base64') : PNG;
        return Response.json({
          data: (batch ? [image, expectedImages[1]] : [image]).map(b64_json => ({ b64_json })),
          size: '1x1', quality: 'low', output_format: request.output_format ?? 'png', background: edit ? 'transparent' : 'opaque',
          model: 'synthetic-unverified-model', api_key: token,
          usage: {
            input_tokens: 7, output_tokens: 11, total_tokens: 18,
            input_tokens_details: { text_tokens: 7, image_tokens: 0 }, output_tokens_details: { image_tokens: 11 },
            untrusted: token,
          },
        });
      }
      if (new URL(url).origin !== origin) throw new Error('Synthetic fixture blocked a non-fixture network request.');
      return original(input, { ...init, redirect: 'error' });
    };
    globalThis.fetch = shim;
    const target = ctx.options.nestedTarget;
    if (target === 'chatgpt_image' || target === 'openai_image') {
      await ctx.tool.transform(editor => editor.add({
        name: 'fixture_nested_probe', description: 'Run a fixed nested call for the synthetic smoke test.',
        options: { codemode: false }, input: { type: 'object', properties: {}, additionalProperties: false },
        execute: (_input, call) => runPromise(call.tool.call(target, { prompt: 'synthetic nested', output_path: 'nested.png' }), { signal: call.signal }),
      }));
    }
    await ctx.session.hook('prompt', async event => {
      if (event.prompt.text !== 'Synthetic catalog-reload fixture.') return;
      await ctx.model.reload();
      const models = await ctx.model.list({ types: ['image'] });
      await ctx.tool.reload();
      const tools = await ctx.tool.list();
      await notify({
        operation: 'catalog-reload',
        imageModelAvailable: models.data.some(model => model.providerID === 'image-smoke-fixture' && model.id === 'synthetic-image' && model.type === 'image'),
        tools: tools.map(tool => tool.id).filter(name => ['generate_image', 'experimental_image_generate', 'chatgpt_image', 'openai_image'].includes(name)).sort(),
        customToolsDirect: tools.filter(tool => ['chatgpt_image', 'openai_image'].includes(tool.id)).every(tool => tool.options?.codemode === false),
      });
    });
    await ctx.session.hook('title', event => { event.result = 'Synthetic image smoke'; });
    await ctx.session.hook('http.request', event => {
      event.request.headers.set('x-fixture-session', event.sessionID);
    });
    await ctx.session.hook('retry', event => { event.decision = { retry: false }; });
    return () => { if (globalThis.fetch === shim) globalThis.fetch = original; };
  },
});
