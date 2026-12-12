import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { canonicalBase64Size } from './base64.ts';
import { validPng } from './raster.ts';
import { decodeImage, imageResponseError, type ImageResponseMetadata } from './image-response.ts';
import { localImageError, sendImageRequest } from './image-transport.ts';

export type CodexAuth = { accessToken: string; accountId?: string };

export type ImageRequest = {
  prompt: string;
  background: 'opaque' | 'transparent';
  images?: readonly string[];
};

type ImageResult = {
  bytes: Buffer;
  requestedModel: string;
  effectiveModel: null;
} & ImageResponseMetadata;

export const codexModel = 'gpt-image-2';
export const codexRequestLimit = 48 * 1024 * 1024;

function checkRequestSize(size: number): void {
  if (size > codexRequestLimit) throw localImageError('Image request exceeds the 48 MiB limit.');
}

export async function generateImage(
  input: ImageRequest,
  auth: CodexAuth,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<ImageResult> {
  return sendImageRequest('Codex', signal, fetcher, () => {
    if (!auth.accessToken.trim()) throw localImageError('A ChatGPT access token must be configured. Sign in to ChatGPT again.', 'authentication');
    const references = input.images ?? [];
    let requestSize = Buffer.byteLength(input.prompt);
    checkRequestSize(requestSize);
    for (const image of references) {
      requestSize += Buffer.byteLength(image);
      checkRequestSize(requestSize);
      if (!/^data:image\/[a-zA-Z0-9.+-]+;base64,/.test(image)) {
        throw localImageError('Reference images must be base64 image data URLs.');
      }
      if (canonicalBase64Size(image.slice(image.indexOf(',') + 1)) === undefined) {
        throw localImageError('Codex image data is not valid base64.');
      }
    }
    const body = JSON.stringify({
      model: codexModel,
      quality: 'auto',
      size: 'auto',
      prompt: input.prompt,
      background: input.background,
      ...(references.length ? { images: references.map(image_url => ({ image_url })) } : {}),
    });
    checkRequestSize(Buffer.byteLength(body));
    const headers: Record<string, string> = {
      Authorization: `Bearer ${auth.accessToken}`,
      originator: 'opencode',
      'x-codex-image-turn-id': randomUUID(),
    };
    if (auth.accountId) headers['ChatGPT-Account-Id'] = auth.accountId;
    const endpoint = references.length ? 'edits' : 'generations';
    return {
      url: `https://chatgpt.com/backend-api/codex/images/${endpoint}`,
      headers,
      body,
      maxResponseBytes: codexRequestLimit,
      decode(data, metadata) {
        const bytes = decodeImage('Codex', data[0]);
        if (!validPng(bytes)) throw imageResponseError('Codex returned an invalid or truncated PNG image.');
        return { bytes, requestedModel: codexModel, effectiveModel: null, ...metadata };
      },
    };
  });
}
