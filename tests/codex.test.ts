import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { test } from 'node:test';
import { generateImage, type ImageRequest } from '../src/codex.ts';
import { PNG, SECRET, safeError } from './fixtures/image-transport.ts';

const INPUT: ImageRequest = { prompt: 'private prompt', background: 'opaque' };
const AUTH = { accessToken: 'private-token', accountId: 'private-account' };
const MAX_BODY_BYTES = 48 * 1024 * 1024;
const invalidRequest = { category: 'invalid_request', phase: 'local', outcome: 'not_submitted' } as const;

function imageResponse(): Response {
  return Response.json({ data: [{ b64_json: PNG.toString('base64') }], model: 'unverified-model' });
}

function call(fetcher: typeof fetch, input = INPUT, signal = new AbortController().signal) {
  return generateImage(input, AUTH, signal, fetcher);
}

test('generates one image with fixed endpoint, auth, model, options and no redirects', async () => {
  const signal = new AbortController().signal;
  let calls = 0;
  const result = await call(async (url, init) => {
    calls++;
    assert.equal(url, 'https://chatgpt.com/backend-api/codex/images/generations');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.signal, signal);
    assert.equal(init?.redirect, 'error');
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('authorization'), `Bearer ${AUTH.accessToken}`);
    assert.equal(headers.get('chatgpt-account-id'), AUTH.accountId);
    assert.equal(headers.get('content-type'), 'application/json');
    assert.equal(headers.get('originator'), 'opencode');
    assert.match(headers.get('x-codex-image-turn-id') ?? '', /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/);
    assert.deepEqual(JSON.parse(String(init?.body)), {
      model: 'gpt-image-2', quality: 'auto', size: 'auto', prompt: INPUT.prompt, background: 'opaque',
    });
    return imageResponse();
  }, INPUT, signal);
  assert.equal(calls, 1);
  assert.deepEqual(result, { bytes: PNG, requestedModel: 'gpt-image-2', effectiveModel: null });
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});

test('edits with data URLs and transparent background', async () => {
  const images = Object.freeze([`data:image/png;base64,${PNG.toString('base64')}`]);
  await call(async (url, init) => {
    assert.equal(url, 'https://chatgpt.com/backend-api/codex/images/edits');
    assert.deepEqual(JSON.parse(String(init?.body)), {
      model: 'gpt-image-2', quality: 'auto', size: 'auto', prompt: INPUT.prompt,
      background: 'transparent', images: [{ image_url: images[0] }],
    });
    return imageResponse();
  }, { ...INPUT, background: 'transparent', images });
});

test('omits optional account ID and creates a fresh turn ID for every request', async () => {
  const ids = new Set<string>();
  const fetcher: typeof fetch = async (url, init) => {
    assert.equal(url, 'https://chatgpt.com/backend-api/codex/images/generations');
    const headers = new Headers(init?.headers);
    assert.equal(headers.has('chatgpt-account-id'), false);
    ids.add(headers.get('x-codex-image-turn-id') ?? '');
    assert.equal('images' in JSON.parse(String(init?.body)), false);
    return imageResponse();
  };
  for (let i = 0; i < 2; i++) {
    await generateImage({ ...INPUT, images: [] }, { accessToken: AUTH.accessToken }, new AbortController().signal, fetcher);
  }
  assert.equal(ids.size, 2);
});

test('Codex uses only the first image, even when later entries are invalid', async () => {
  const valid = { b64_json: PNG.toString('base64') };
  const result = await call(async () => Response.json({ data: [valid, null] }));
  assert.deepEqual(result.bytes, PNG);
  for (const data of [[], [null, valid]]) {
    await assert.rejects(call(async () => Response.json({ data })), safeError(/no image data/));
  }
});

test('rejects reference URLs and malformed or noncanonical base64 without sending a request', async () => {
  for (const image of [
    'https://example.com/private-token.png', 'data:text/plain;base64,AAAA',
    'data:image/png;base64,!!!!', 'data:image/png;base64,AB==', 'data:image/png;base64,',
  ]) {
    let called = false;
    await assert.rejects(call(async () => { called = true; return imageResponse(); }, { ...INPUT, images: [image] }),
      safeError(/data URLs|valid base64/, invalidRequest));
    assert.equal(called, false);
  }
});

test('limits request memory before serialization and fetch', async () => {
  let called = false;
  await assert.rejects(call(async () => { called = true; return imageResponse(); }, {
    ...INPUT, prompt: 'a'.repeat(MAX_BODY_BYTES + 1),
  }), safeError(/request exceeds the 48 MiB limit/, invalidRequest));
  assert.equal(called, false);
});

test('returns only validated response metadata while preserving requested and unknown effective model', async () => {
  const reported = { size: '1536x1024', quality: 'high', background: 'transparent', output_format: 'png' };
  const usage = { input_tokens: 5, output_tokens: 8, total_tokens: 13, output_tokens_details: { image_tokens: 8 } };
  const result = await call(async () => Response.json({
    data: [{ b64_json: PNG.toString('base64'), revised_prompt: SECRET, model: SECRET }],
    ...reported, usage: { ...usage, account: SECRET, cost: 1.99 }, model: SECRET, request_id: SECRET, safety_identifier: SECRET,
  }));
  assert.deepEqual(result, { bytes: PNG, requestedModel: 'gpt-image-2', effectiveModel: null, reported, usage });
  assert.ok(!JSON.stringify(result).includes('private'));
});

test('does not fabricate response metadata or return unknown or malformed metadata', async () => {
  for (const metadata of [{}, { size: SECRET, quality: SECRET, background: SECRET, output_format: SECRET, usage: { account: SECRET, total_tokens: SECRET } }]) {
    const result = await call(async () => Response.json({ data: [{ b64_json: PNG.toString('base64') }], ...metadata, model: SECRET }));
    assert.deepEqual(result, { bytes: PNG, requestedModel: 'gpt-image-2', effectiveModel: null });
  }
});
