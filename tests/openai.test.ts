import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { getEventListeners } from 'node:events';
import { inflateSync } from 'node:zlib';
import { test } from 'node:test';
import { generateApiImages } from '../src/openai.ts';
import type { ImageUpload } from '../src/openai.ts';
import { PNG, SECRET, safeError } from './fixtures/image-transport.ts';

const PNG2 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAANSURBVBhXY/jPwPAfAAUAAf+mXJtdAAAAAElFTkSuQmCC', 'base64');
const JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAABAAEDASIAAhEBAxEB/'
  + '8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/'
  + '8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD50ooor8MP9Uz/2Q==',
  'base64',
);
const WEBP = Buffer.from('UklGRhwAAABXRUJQVlA4TA8AAAAvAAAAAAcQ/Y/+ByKi/wEA', 'base64');
const LOSSY_WEBP = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');
const INPUT = Object.freeze({ prompt: 'private prompt', model: 'gpt-image-2.5-sunburst', quality: 'max', size: '3840x2160', n: 1, output_format: 'png' });
const KEY = 'private-key';
const REFERENCE: ImageUpload = Object.freeze({ bytes: PNG, mime: 'image/png', name: 'C:\\private-account\\reference.png' });
const MAX_REQUEST_BYTES = 200 * 1024 * 1024;
const invalidRequest = { category: 'invalid_request', phase: 'local', outcome: 'not_submitted' } as const;
type Parameters = Readonly<Record<string, string | number>>;
type Overlays = { mask?: ImageUpload; markup?: ImageUpload };

function imageResponse(images: readonly Buffer[] = [PNG]): Response {
  return Response.json({
    data: images.map(bytes => ({ b64_json: bytes.toString('base64'), revised_prompt: SECRET })),
    model: SECRET, usage: { account: SECRET },
  }, { headers: { 'x-request-id': SECRET } });
}

function call(fetcher: typeof fetch, parameters: Parameters = INPUT, signal = new AbortController().signal, images: readonly ImageUpload[] = [], overlays: Overlays = {}) {
  return generateApiImages(parameters, images, overlays, KEY, signal, fetcher);
}

test('forwards parent defaults as JSON with only API auth and never follows redirects', async () => {
  const signal = new AbortController().signal;
  let calls = 0;
  const result = await call(async (url, init) => {
    calls++;
    assert.equal(url, 'https://api.openai.com/v1/images/generations');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.signal, signal);
    assert.equal(init?.redirect, 'error');
    const headers = new Headers(init?.headers);
    assert.deepEqual([...headers], [['authorization', `Bearer ${KEY}`], ['content-type', 'application/json']]);
    assert.deepEqual(JSON.parse(String(init?.body)), INPUT);
    return imageResponse();
  }, INPUT, signal);
  assert.equal(calls, 1);
  assert.deepEqual(result, [{ bytes: PNG, mime: 'image/png' }]);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});

test('preserves every passed generation scalar override and does not mutate input', async () => {
  const parameters = Object.freeze({
    ...INPUT, model: 'gpt-image-2.5-flare-2026-09-08', quality: 'low', size: '1024x1024', n: 2,
    output_format: 'webp', output_compression: 0, background: 'transparent', moderation: 'low',
    safety_identifier: 'private-account', user: 'private-account', future_scalar: 'forwarded',
  });
  const result = await call(async (_, init) => {
    assert.deepEqual(JSON.parse(String(init?.body)), parameters);
    return imageResponse([WEBP, WEBP]);
  }, parameters);
  assert.deepEqual(result, [{ bytes: WEBP, mime: 'image/webp' }, { bytes: WEBP, mime: 'image/webp' }]);
});

test('does not invent generation defaults when the parent omits them', async () => {
  const parameters = { prompt: 'private prompt' };
  await call(async (_, init) => {
    assert.deepEqual(JSON.parse(String(init?.body)), parameters);
    return imageResponse();
  }, parameters);
});

for (const images of [[], [REFERENCE]]) {
  test(`never sends orientation, response_format, or stream (${images.length ? 'edit' : 'generate'})`, async () => {
    await call(async (_, init) => {
      const fields = init?.body instanceof FormData ? Object.fromEntries(init.body) : JSON.parse(String(init?.body));
      for (const key of ['orientation', 'response_format', 'stream']) assert.equal(key in fields, false);
      assert.equal(fields.size, INPUT.size);
      return imageResponse();
    }, { ...INPUT, orientation: 'landscape', response_format: 'url', stream: 'true' }, undefined, images);
  });
}

test('multipart edits preserve references, scalar fields, basename filenames, and mask with a generated boundary', async () => {
  const parameters = Object.freeze({ ...INPUT, input_fidelity: 'high', background: 'transparent', safety_identifier: 'private-account', user: 'private-account' });
  const images = Object.freeze([REFERENCE, { bytes: JPEG, mime: 'image/jpeg', name: '/private-account/second picture.jpg' }]);
  const overlays = Object.freeze({ mask: { bytes: PNG2, mime: 'image/png', name: 'masks\\alpha.png' } });
  const signal = new AbortController().signal;
  await call(async (url, init) => {
    assert.equal(url, 'https://api.openai.com/v1/images/edits');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.signal, signal);
    assert.ok(init?.body instanceof FormData);
    assert.deepEqual([...new Headers(init.headers)], [['authorization', `Bearer ${KEY}`]]);
    const request = new Request(url, init);
    assert.match(request.headers.get('content-type') ?? '', /^multipart\/form-data; boundary=/);
    const form = await request.formData();
    for (const [key, value] of Object.entries(parameters)) assert.equal(form.get(key), String(value));
    assert.equal(form.has('image'), false);
    assert.equal(form.has('images'), false);
    assert.equal(form.has('markup'), false);
    const references = form.getAll('image[]');
    assert.equal(references.length, 2);
    for (const [index, name] of ['reference.png', 'second picture.jpg'].entries()) {
      const file = references[index];
      assert.ok(file instanceof File);
      assert.equal(file.name, name);
      assert.equal(file.type, images[index]!.mime);
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), images[index]!.bytes);
    }
    const mask = form.get('mask');
    assert.ok(mask instanceof File);
    assert.equal(mask.name, 'alpha.png');
    assert.equal(mask.type, 'image/png');
    assert.deepEqual(Buffer.from(await mask.arrayBuffer()), PNG2);
    return imageResponse();
  }, parameters, signal, images, overlays);
});

test('multipart uploads snapshot exactly the reference and overlay Buffer slices', async () => {
  const backing = Buffer.concat([Buffer.from(SECRET), PNG, PNG2, Buffer.from(SECRET)]);
  const first = backing.subarray(SECRET.length, SECRET.length + PNG.length);
  const second = backing.subarray(SECRET.length + PNG.length, -SECRET.length);
  const shared = Buffer.from(new SharedArrayBuffer(backing.length));
  backing.copy(shared);
  const markup = shared.subarray(SECRET.length, SECRET.length + PNG.length);
  await call(async (url, init) => {
    backing.fill(0);
    shared.fill(0);
    const form = await new Request(url, init).formData();
    for (const [field, expected] of [['image[]', PNG], ['mask', PNG2], ['markup', PNG]] as const) {
      const file = form.get(field);
      assert.ok(file instanceof File);
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), expected);
    }
    return imageResponse();
  }, INPUT, undefined, [{ ...REFERENCE, bytes: first }], {
    mask: { ...REFERENCE, bytes: second }, markup: { ...REFERENCE, bytes: markup },
  });
});

test('2.6 mask uploads preserve transparent alpha and hidden RGB across multipart serialization', async () => {
  const mask = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4//8/AwAI/AL+p5qgoAAAAABJRU5ErkJggg==', 'base64');
  assert.equal(mask[25], 6);
  assert.deepEqual([...inflateSync(mask.subarray(41, 54))], [0, 255, 255, 255, 0]);
  for (const model of ['gpt-image-2.6-sunburst', 'gpt-image-2.6-flare']) {
    let requests = 0;
    await call(async (url, init) => {
      requests++;
      const form = await new Request(url, init).formData();
      assert.equal(form.get('model'), model);
      assert.equal(form.has('markup'), false);
      const file = form.get('mask');
      assert.ok(file instanceof File);
      assert.equal(file.type, 'image/png');
      const sent = Buffer.from(await file.arrayBuffer());
      assert.deepEqual(sent, mask);
      assert.deepEqual([...inflateSync(sent.subarray(41, 54))], [0, 255, 255, 255, 0]);
      return imageResponse();
    }, { ...INPUT, model }, undefined, [REFERENCE], { mask: { bytes: mask, mime: 'image/png', name: 'mask.png' } });
    assert.equal(requests, 1);
  }
});

for (const overlays of [{}, { markup: REFERENCE }, { markup: REFERENCE, mask: REFERENCE }]) {
  test(`appends exactly the supplied overlays: ${Object.keys(overlays).join(',') || 'none'}`, async () => {
    await call(async (_, init) => {
      assert.ok(init?.body instanceof FormData);
      for (const key of ['mask', 'markup']) {
        assert.equal(init.body.has(key), key in overlays);
        if (key in overlays) {
          const file = init.body.get(key);
          assert.ok(file instanceof File);
          assert.equal(file.name, 'reference.png');
          assert.deepEqual(Buffer.from(await file.arrayBuffer()), PNG);
        }
      }
      return imageResponse();
    }, INPUT, undefined, [REFERENCE], overlays);
  });
}

test('rejects overlays without references before sending a request', async () => {
  for (const overlays of [{ mask: REFERENCE }, { markup: REFERENCE }]) {
    let called = false;
    await assert.rejects(call(async () => { called = true; return imageResponse(); }, INPUT, undefined, [], overlays), safeError(/requires a reference image/, invalidRequest));
    assert.equal(called, false);
  }
});

for (const [format, bytes] of [['png', PNG], ['jpeg', JPEG], ['webp', WEBP]] as const) {
  test(`validates actual ${format} bytes and returns every requested image`, async () => {
    const result = await call(async () => imageResponse([bytes, bytes]), { ...INPUT, output_format: format, n: 2 });
    assert.deepEqual(result, [{ bytes, mime: `image/${format}` }, { bytes, mime: `image/${format}` }]);
  });
  test(`rejects ${format} output when another format was requested`, async () => {
    await assert.rejects(call(async () => imageResponse([bytes]), { ...INPUT, output_format: format === 'png' ? 'jpeg' : 'png' }), safeError(/does not match/));
  });
}

test('preserves image order and discards response metadata', async () => {
  const result = await call(async () => imageResponse([PNG2, PNG]), { ...INPUT, n: 2 });
  assert.deepEqual(result, [{ bytes: PNG2, mime: 'image/png' }, { bytes: PNG, mime: 'image/png' }]);
});

for (const [count, images] of [[1, []], [2, [PNG]], [1, [PNG, PNG]]] as const) {
  test(`rejects a partial or excess result: expected ${count}, received ${images.length}`, async () => {
    await assert.rejects(call(async () => imageResponse(images), { ...INPUT, n: count }), safeError(/requested number/));
  });
}

test('rejects an entire batch when a later image is invalid', async () => {
  await assert.rejects(call(async () => imageResponse([PNG, Buffer.from(SECRET)]), { ...INPUT, n: 2 }), safeError(/invalid or truncated/));
});

test('rejects truncated JPEGs, garbage between markers, and missing frames or scan data', async () => {
  const badLength = Buffer.from(JPEG);
  badLength.writeUInt16BE(0xffff, 4);
  const zeroWidth = Buffer.from(JPEG);
  const frame = zeroWidth.indexOf(Buffer.from([0xff, 0xc0]));
  assert.ok(frame >= 0);
  zeroWidth.writeUInt16BE(0, frame + 7);
  for (const bytes of [
    JPEG.subarray(0, -1), JPEG.subarray(0, 10), Buffer.concat([JPEG, Buffer.from([0])]), badLength, zeroWidth,
    Buffer.from('ffd8ff00000000000000ffd9', 'hex'), Buffer.from('ffd8ffe00008000000000000ffd9', 'hex'),
    Buffer.concat([JPEG.subarray(0, JPEG.indexOf(Buffer.from([0xff, 0xda]))), Buffer.from([0xff, 0xd9])]),
  ]) await assert.rejects(call(async () => imageResponse([bytes]), { ...INPUT, output_format: 'jpeg' }), safeError(/invalid or truncated/));
});

test('accepts lossy, lossless and extended WebP containers and rejects malformed chunk lengths or headers', async () => {
  assert.deepEqual(await call(async () => imageResponse([LOSSY_WEBP]), { ...INPUT, output_format: 'webp' }), [{ bytes: LOSSY_WEBP, mime: 'image/webp' }]);
  const extended = Buffer.concat([WEBP.subarray(0, 12), Buffer.from('565038580a00000000000000000000000000', 'hex'), WEBP.subarray(12)]);
  extended.writeUInt32LE(extended.length - 8, 4);
  assert.deepEqual(await call(async () => imageResponse([extended]), { ...INPUT, output_format: 'webp' }), [{ bytes: extended, mime: 'image/webp' }]);
  const badLength = Buffer.from(WEBP);
  badLength.writeUInt32LE(0xffffffff, 16);
  const badHeader = Buffer.from(WEBP);
  badHeader[20] = 0;
  const onlyExtended = extended.subarray(0, 30);
  onlyExtended.writeUInt32LE(onlyExtended.length - 8, 4);
  for (const bytes of [WEBP.subarray(0, 12), WEBP.subarray(0, -1), Buffer.concat([WEBP, Buffer.from([0])]), badLength, badHeader, onlyExtended]) {
    await assert.rejects(call(async () => imageResponse([bytes]), { ...INPUT, output_format: 'webp' }), safeError(/invalid or truncated/));
  }
});

test('limits aggregate upload bytes including mask and markup before multipart allocation or fetch', async () => {
  const upload = { ...REFERENCE, bytes: Buffer.alloc(1024 * 1024) };
  const images = Array.from({ length: MAX_REQUEST_BYTES / upload.bytes.length }, () => upload);
  for (const overlays of [{ mask: REFERENCE }, { markup: REFERENCE }]) {
    let called = false;
    await assert.rejects(call(async () => { called = true; return imageResponse(); }, {}, undefined, images, overlays), safeError(/200 MiB/, invalidRequest));
    assert.equal(called, false);
  }
});

test('checks scalar bytes together with uploads before allocating a multipart body', async () => {
  const upload = { ...REFERENCE, bytes: Buffer.alloc(1024 * 1024) };
  const images = Array.from({ length: MAX_REQUEST_BYTES / upload.bytes.length }, () => upload);
  let called = false;
  await assert.rejects(call(async () => { called = true; return imageResponse(); }, INPUT, undefined, images), safeError(/200 MiB/, invalidRequest));
  assert.equal(called, false);
});

test('rejects unsupported output formats and impossible counts before fetching', async () => {
  for (const parameters of [{ ...INPUT, output_format: SECRET }, { ...INPUT, n: 0 }, { ...INPUT, n: 1.5 }, { ...INPUT, n: NaN }]) {
    let called = false;
    await assert.rejects(call(async () => { called = true; return imageResponse(); }, parameters), safeError(/format must be|count must be/, invalidRequest));
    assert.equal(called, false);
  }
});

test('requires a valid authoring model for SVG and rejects that parameter for other formats', async () => {
  const svg = { ...INPUT, model: 'gpt-image-2.6-sunburst', output_format: 'svg' };
  for (const parameters of [svg, { ...svg, svg_model: 'bad\nmodel' }, { ...svg, svg_model: 123 }, { ...INPUT, svg_model: 'gpt-6-astra' }]) {
    let called = false;
    await assert.rejects(call(async () => { called = true; return imageResponse(); }, parameters), safeError(/valid svg_model/, invalidRequest));
    assert.equal(called, false);
  }
});

test('returns response-level reported settings and aggregate usage on the first image only', async () => {
  const reported = { size: '1024x1024', quality: 'high', background: 'opaque', output_format: 'png' };
  const usage = { input_tokens: 4, output_tokens: 8, total_tokens: 12, input_tokens_details: { text_tokens: 4, image_tokens: 0 } };
  const result = await call(async () => Response.json({
    data: [PNG, PNG2].map(bytes => ({ b64_json: bytes.toString('base64'), model: SECRET, usage: { input_tokens: 999 }, size: SECRET })),
    ...reported, usage: { ...usage, account: SECRET, cost: 1.99 }, model: SECRET, effective_model: SECRET, safety_identifier: SECRET,
  }), { ...INPUT, n: 2 });
  assert.deepEqual(result, [
    { bytes: PNG, mime: 'image/png', reported, usage },
    { bytes: PNG2, mime: 'image/png' },
  ]);
  assert.ok(!JSON.stringify(result).includes('private'));
});

test('metadata is not fabricated from API request settings when the response omits it', async () => {
  const result = await call(async () => imageResponse());
  assert.equal(result[0]?.reported, undefined);
  assert.equal(result[0]?.usage, undefined);
});
