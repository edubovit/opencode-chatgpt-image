import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { validPng } from './files.ts';
import { ImageRequestError, imageCancellation, imageResponseMetadata, imageStatusError } from './image-response.ts';
import type { ImageErrorCategory, ImageErrorPhase, ImageResponseMetadata } from './image-response.ts';

export type CodexAuth = { accessToken: string; accountId?: string };

export type ImageRequest = {
  prompt: string;
  background: 'opaque' | 'transparent';
  images?: readonly string[];
};

export type ImageResult = {
  bytes: Buffer;
  requestedModel: string;
  effectiveModel: null;
} & ImageResponseMetadata;

const MODEL = 'gpt-image-2';
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_BODY_BYTES = 48 * 1024 * 1024;

class ImageError extends ImageRequestError {
  constructor(message: string, category: ImageErrorCategory = 'invalid_response', phase: ImageErrorPhase = 'response') {
    super(category, message, { phase, outcome: phase === 'local' ? 'not_submitted' : 'ambiguous' });
  }
}

function checkCancellation(signal: AbortSignal, phase: ImageErrorPhase = 'response'): void {
  if (signal.aborted) throw imageCancellation(signal, phase);
}

function discardBody(response: Response): void {
  void response.body?.cancel().catch(() => {});
}

async function readBody(response: Response, signal: AbortSignal): Promise<string> {
  checkCancellation(signal);
  if (Number(response.headers.get('content-length')) > MAX_BODY_BYTES) {
    discardBody(response);
    throw new ImageError('Codex image response exceeds the 48 MiB limit.', 'response_limit');
  }
  if (!response.body) throw new ImageError('Codex returned no image data.');

  const reader = response.body.getReader();
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  let buffer = Buffer.allocUnsafe(64 * 1024);
  let size = 0;
  let complete = false;
  try {
    while (true) {
      checkCancellation(signal);
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch {
        checkCancellation(signal);
        throw new ImageError('Could not read the Codex image response. Check connectivity.', 'network');
      }
      checkCancellation(signal);
      if (chunk.done) {
        complete = true;
        return buffer.toString('utf8', 0, size);
      }
      const length = size + chunk.value.byteLength;
      if (length > MAX_BODY_BYTES) {
        throw new ImageError('Codex image response exceeds the 48 MiB limit.', 'response_limit');
      }
      if (length > buffer.length) {
        const expanded = Buffer.allocUnsafe(Math.min(MAX_BODY_BYTES, Math.max(length, buffer.length * 2)));
        buffer.copy(expanded, 0, 0, size);
        buffer = expanded;
      }
      buffer.set(chunk.value, size);
      size = length;
    }
  } finally {
    signal.removeEventListener('abort', abort);
    if (!complete) abort();
    reader.releaseLock();
  }
}

function base64Size(value: string, phase: ImageErrorPhase = 'response'): number {
  if (!value || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    throw new ImageError('Codex image data is not valid base64.', phase === 'local' ? 'invalid_request' : 'invalid_response', phase);
  }
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const tail = value.slice(-4);
  if (Buffer.from(tail, 'base64').toString('base64') !== tail) {
    throw new ImageError('Codex image data is not valid base64.', phase === 'local' ? 'invalid_request' : 'invalid_response', phase);
  }
  return value.length / 4 * 3 - padding;
}

function responseImage(body: string): ImageResult {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new ImageError('Codex returned invalid JSON.');
  }
  const data = value && typeof value === 'object' && 'data' in value ? value.data : undefined;
  const image: unknown = Array.isArray(data) ? data[0] : undefined;
  const encoded = image && typeof image === 'object' && 'b64_json' in image ? image.b64_json : undefined;
  if (typeof encoded !== 'string' || !encoded) throw new ImageError('Codex returned no image data.');
  if (encoded.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 || base64Size(encoded) > MAX_IMAGE_BYTES) {
    throw new ImageError('Codex image exceeds the 32 MiB limit.', 'response_limit');
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (!validPng(bytes)) throw new ImageError('Codex returned an invalid or truncated PNG image.');
  return { bytes, requestedModel: MODEL, effectiveModel: null, ...imageResponseMetadata(value) };
}

export async function generateImage(
  input: ImageRequest,
  auth: CodexAuth,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<ImageResult> {
  let phase: ImageErrorPhase = 'local';
  try {
    checkCancellation(signal, phase);
    if (!auth.accessToken.trim()) throw new ImageError('A ChatGPT access token must be configured. Sign in to ChatGPT again.', 'authentication', phase);
    const references = input.images ?? [];
    let requestSize = Buffer.byteLength(input.prompt);
    for (const image of references) {
      requestSize += Buffer.byteLength(image);
      if (requestSize > MAX_BODY_BYTES) throw new ImageError('Image request exceeds the 48 MiB limit.', 'invalid_request', phase);
      if (!/^data:image\/[a-zA-Z0-9.+-]+;base64,/.test(image)) {
        throw new ImageError('Reference images must be base64 image data URLs.', 'invalid_request', phase);
      }
      base64Size(image.slice(image.indexOf(',') + 1), phase);
    }
    if (requestSize > MAX_BODY_BYTES) throw new ImageError('Image request exceeds the 48 MiB limit.', 'invalid_request', phase);
    const body = JSON.stringify({
      model: MODEL,
      quality: 'auto',
      size: 'auto',
      prompt: input.prompt,
      background: input.background,
      ...(references.length ? { images: references.map(image_url => ({ image_url })) } : {}),
    });
    if (Buffer.byteLength(body) > MAX_BODY_BYTES) throw new ImageError('Image request exceeds the 48 MiB limit.', 'invalid_request', phase);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${auth.accessToken}`,
      'Content-Type': 'application/json',
      originator: 'opencode',
      'x-codex-image-turn-id': randomUUID(),
    };
    if (auth.accountId) headers['ChatGPT-Account-Id'] = auth.accountId;
    const requestHeaders = new Headers(headers);
    checkCancellation(signal, phase);
    const endpoint = references.length ? 'edits' : 'generations';
    phase = 'dispatch';
    const response = await fetcher(`https://chatgpt.com/backend-api/codex/images/${endpoint}`, {
      method: 'POST',
      headers: requestHeaders,
      body,
      signal,
      redirect: 'error',
    });
    phase = 'response';
    if (signal.aborted) {
      discardBody(response);
      throw imageCancellation(signal, phase);
    }
    if (!response.ok) {
      throw await imageStatusError('Codex', response, signal);
    }
    const result = responseImage(await readBody(response, signal));
    checkCancellation(signal);
    return result;
  } catch (error) {
    checkCancellation(signal, phase);
    if (error instanceof ImageRequestError) throw error;
    if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
      throw new ImageError(error.name === 'TimeoutError' ? 'Image generation timed out.' : 'Image generation was cancelled.', error.name === 'TimeoutError' ? 'timeout' : 'cancelled', phase);
    }
    throw new ImageError(phase === 'local' ? 'Codex image request failed. Check the request parameters and credentials.' : 'Codex image request failed. Check connectivity.', phase === 'local' ? 'invalid_request' : 'network', phase);
  }
}
