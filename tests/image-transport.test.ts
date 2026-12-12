import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { getEventListeners } from 'node:events';
import { test } from 'node:test';
import { generateImage } from '../src/codex.ts';
import { ImageRequestError } from '../src/image-response.ts';
import { generateApiImages } from '../src/openai.ts';
import { PNG, SECRET, safeError, type ExpectedError } from './fixtures/image-transport.ts';

const prompt = 'private prompt';
const local = { phase: 'local', outcome: 'not_submitted' } as const;
const dispatch = { phase: 'dispatch', outcome: 'ambiguous' } as const;
const response = { phase: 'response', outcome: 'ambiguous' } as const;
const invalidResponse = { ...response, category: 'invalid_response' } as const;
const cancelled = { category: 'cancelled', name: 'AbortError' } as const;
const timedOut = { category: 'timeout', name: 'TimeoutError' } as const;

for (const provider of ['Codex', 'OpenAI'] as const) {
  const maxMiB = provider === 'Codex' ? 48 : 256;
  const endpoint = provider === 'Codex'
    ? 'https://chatgpt.com/backend-api/codex/images/generations'
    : 'https://api.openai.com/v1/images/generations';

  async function request(fetcher: typeof fetch, signal: AbortSignal, credential = 'private-key') {
    if (provider === 'Codex') {
      const auth = { accessToken: credential, accountId: 'private-account' };
      return (await generateImage({ prompt, background: 'opaque' }, auth, signal, fetcher)).bytes;
    }
    const images = await generateApiImages({ prompt }, [], {}, credential, signal, fetcher);
    return images[0]!.bytes;
  }

  async function rejects(
    fetcher: typeof fetch, message: RegExp, expected: ExpectedError,
    signal = new AbortController().signal, credential?: string,
  ) {
    const calls: Parameters<typeof fetch>[] = [];
    await assert.rejects(request((...args) => {
      calls.push(args);
      return fetcher(...args);
    }, signal, credential), safeError(message, expected));
    assert.equal(calls.length, expected.phase === 'local' ? 0 : 1);
    for (const [url, init] of calls) {
      assert.equal(url, endpoint);
      assert.equal(init?.redirect, 'error');
      assert.equal(init?.signal, signal);
    }
    assert.equal(getEventListeners(signal, 'abort').length, 0);
  }

  test(`${provider}: missing credentials and invalid headers fail before dispatch`, async () => {
    const fetcher = async () => new Response(null);
    for (const credential of ['', '   ']) {
      const message = provider === 'Codex' ? /access token must be configured/ : /API key must be configured/;
      await rejects(fetcher, message, { ...local, category: 'authentication' }, undefined, credential);
    }
    await rejects(fetcher, /request failed/, { ...local, category: 'invalid_request' }, undefined, `${SECRET}\ninvalid`);
  });

  for (const [status, category, message] of [
    [401, 'authentication', /authentication/], [403, 'access_denied', /access was denied/],
    [429, 'rate_limit_or_quota', /rate or usage limit/], [408, 'timeout', /timed out/],
    [500, 'remote_error', /temporarily unavailable/], [503, 'remote_error', /temporarily unavailable/],
    [400, 'invalid_request', /rejected/], [422, 'invalid_request', /rejected/],
    [404, 'remote_error', /rejected/], [302, 'remote_error', /rejected/], [307, 'remote_error', /rejected/],
  ] as const) {
    test(`${provider}: HTTP ${status} discards sensitive bodies and never retries`, async () => {
      let discarded = false;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(Buffer.from(SECRET)); },
        cancel() { discarded = true; },
      });
      const headers = { 'x-request-id': SECRET, 'x-codex-imagegen-request-id': SECRET, location: 'https://example.com/private-key' };
      const outcome = status >= 500 || status === 408 ? 'ambiguous' : 'remote_rejected';
      await rejects(async () => new Response(stream, { status, headers }), message, { category, phase: 'response', outcome, status });
      assert.equal(discarded, true);
    });
  }

  test(`${provider}: preserves only known rejection details and the HTTP outcome`, async () => {
    for (const [status, code, category] of [
      [429, 'insufficient_quota', 'quota'], [429, 'rate_limit_exceeded', 'rate_limit'],
      [400, 'content_policy_violation', 'content_filter'], [503, undefined, 'remote_error'],
    ] as const) {
      await rejects(async () => Response.json({ error: { code, message: SECRET } }, { status }), /./, {
        category, phase: 'response', outcome: status === 503 ? 'ambiguous' : 'remote_rejected', status,
      });
    }
  });

  test(`${provider}: redacts dispatch failures, including causes and upstream error details`, async () => {
    for (const error of [
      new Error(SECRET, { cause: new Error(SECRET) }),
      new ImageRequestError('invalid_request', SECRET, local),
    ]) {
      await rejects(async () => { throw error; }, /Check connectivity/, { ...dispatch, category: 'network' });
    }
    await rejects(async () => { throw new DOMException(SECRET, 'AbortError'); }, /cancelled/, { ...dispatch, ...cancelled });
    await rejects(async () => { throw new DOMException(SECRET, 'TimeoutError'); }, /timed out/, { ...dispatch, ...timedOut });
  });

  test(`${provider}: missing or malformed response bodies cannot expose their text`, async () => {
    await rejects(async () => new Response(SECRET), /invalid JSON/, invalidResponse);
    await rejects(async () => new Response(null), /no image data/, invalidResponse);
  });

  for (const body of [
    null, {}, { data: null }, { data: {} }, { data: [null] }, { data: [{}] },
    { data: [{ b64_json: 1 }] }, { data: [{ b64_json: '' }] }, { data: [{ url: 'https://example.com/private-key' }] },
  ]) {
    test(`${provider}: rejects missing image data without URL fallback: ${JSON.stringify(body)}`, async () => {
      await rejects(async () => Response.json(body), /no image data/, invalidResponse);
    });
  }

  for (const encoded of ['!!!!', 'AA', 'A===', 'AAAA\n', 'AAAA ', 'AA-A', 'AA_A', 'AB==', 'AAB=', '====', 'data:image/png;base64,AAAA']) {
    test(`${provider}: rejects invalid or noncanonical base64: ${JSON.stringify(encoded)}`, async () => {
      await rejects(async () => Response.json({ data: [{ b64_json: encoded }] }), /valid base64/, invalidResponse);
    });
  }

  test(`${provider}: rejects malformed PNG chunks, headers, dimensions and truncation`, async () => {
    const samples = [
      Buffer.from(SECRET), PNG.subarray(0, 8), PNG.subarray(0, 24), PNG.subarray(0, 33), PNG.subarray(0, -1),
      Buffer.concat([PNG.subarray(0, 33), PNG.subarray(-12)]), Buffer.concat([PNG, Buffer.from([0])]),
      Buffer.concat([PNG.subarray(0, 33), PNG.subarray(8)]),
    ];
    for (const type of ['IHDR', 'IDAT', 'IEND']) {
      const bytes = Buffer.from(PNG);
      const offset = bytes.indexOf(type);
      assert.ok(offset >= 0);
      bytes[offset] = bytes[offset]! | 0x80;
      samples.push(bytes);
    }
    for (const [offset, value] of [[16, 0], [20, 0xffffffff], [8, 12], [33, 0xffffffff]] as const) {
      const bytes = Buffer.from(PNG);
      bytes.writeUInt32BE(value, offset);
      samples.push(bytes);
    }
    for (const depth of [0, 4]) {
      const bytes = Buffer.from(PNG);
      bytes[24] = depth;
      samples.push(bytes);
    }
    for (const bytes of samples) {
      await rejects(async () => Response.json({ data: [{ b64_json: bytes.toString('base64') }] }), /invalid or truncated PNG/, invalidResponse);
    }
  });

  test(`${provider}: reads streamed JSON across buffer growth and UTF-8 byte boundaries`, async () => {
    const signal = new AbortController().signal;
    const json = Buffer.from(JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }], revised_prompt: '秘密' }));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.alloc(64 * 1024, 32));
        for (const byte of json) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    assert.deepEqual(await request(async () => new Response(stream), signal), PNG);
    assert.equal(getEventListeners(signal, 'abort').length, 0);
    assert.equal(stream.locked, false);
  });

  test(`${provider}: redacts response stream failures and releases the reader`, async () => {
    const stream = new ReadableStream<Uint8Array>({ pull() { throw new Error(SECRET); } });
    await rejects(async () => new Response(stream), /Could not read/, { ...response, category: 'network' });
    assert.equal(stream.locked, false);
  });

  test(`${provider}: distinguishes cancellation before, during and immediately after dispatch`, async () => {
    const before = new AbortController();
    before.abort(new Error(SECRET));
    await rejects(async () => new Response(null), /cancelled/, { ...local, ...cancelled }, before.signal);
    const timeout = new AbortController();
    timeout.abort(new DOMException(SECRET, 'TimeoutError'));
    await rejects(async () => new Response(null), /timed out/, { ...local, ...timedOut }, timeout.signal);
    const during = new AbortController();
    await rejects(async () => {
      during.abort(new Error(SECRET));
      throw during.signal.reason;
    }, /cancelled/, { ...dispatch, ...cancelled }, during.signal);
    const after = new AbortController();
    let discarded = false;
    await rejects(async () => {
      after.abort(new Error(SECRET));
      return new Response(new ReadableStream({ cancel() { discarded = true; } }));
    }, /cancelled/, { ...response, ...cancelled }, after.signal);
    assert.equal(discarded, true);
  });

  test(`${provider}: cancels a stalled response reader even when the stream ignores the signal`, async () => {
    const controller = new AbortController();
    let discarded = false;
    let started!: () => void;
    const reading = new Promise<void>(resolve => { started = resolve; });
    const stream = new ReadableStream<Uint8Array>({
      pull() { started(); return new Promise<void>(() => {}); },
      cancel() { discarded = true; },
    }, { highWaterMark: 0 });
    const result = rejects(async () => new Response(stream), /cancelled/, { ...response, ...cancelled }, controller.signal);
    await reading;
    controller.abort(new Error(SECRET));
    await result;
    assert.equal(discarded, true);
    assert.equal(stream.locked, false);
  });

  test(`${provider}: honors cancellation when a response finishes during an abort`, async () => {
    const controller = new AbortController();
    const stream = new ReadableStream<Uint8Array>({
      pull(body) {
        body.close();
        controller.abort(new Error(SECRET));
      },
    }, { highWaterMark: 0 });
    await rejects(async () => new Response(stream), /cancelled/, { ...response, ...cancelled }, controller.signal);
  });

  test(`${provider}: enforces ${maxMiB} MiB by declared and cumulative body length`, async () => {
    const limit = maxMiB * 1024 * 1024;
    const message = new RegExp(`response exceeds the ${maxMiB} MiB limit`);
    const expected = { ...response, category: 'response_limit' } as const;
    await rejects(async () => new Response(null, { headers: { 'content-length': String(limit + 1) } }), message, expected);
    for (const declared of [limit + 1, 1]) {
      let discarded = false;
      let reads = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) { controller.enqueue(reads++ === 0 ? Uint8Array.of(32) : Buffer.allocUnsafe(limit)); },
        cancel() { discarded = true; },
      }, { highWaterMark: 0 });
      const headers = { 'content-length': String(declared) };
      await rejects(async () => new Response(stream, { headers }), message, expected);
      assert.equal(reads, declared === 1 ? 2 : 0);
      assert.equal(discarded, true);
      assert.equal(stream.locked, false);
    }
  });

  test(`${provider}: enforces the 32 MiB decoded image limit before format validation`, async () => {
    const encoded = 'A'.repeat(Math.ceil((32 * 1024 * 1024 + 1) / 3) * 4);
    await rejects(async () => Response.json({ data: [{ b64_json: encoded }] }), /image exceeds the 32 MiB limit/, {
      ...response, category: 'response_limit',
    });
  });
}
