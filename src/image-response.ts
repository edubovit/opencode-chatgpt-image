import { Buffer } from 'node:buffer';
import { isOutputFormat, type OutputFormat } from './api-parameters.ts';
import { canonicalBase64Size } from './base64.ts';

export type ImageProvider = 'OpenAI' | 'Codex';

type ImageReported = {
  size?: string;
  quality?: 'auto' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'standard' | 'hd';
  background?: 'auto' | 'opaque' | 'transparent';
  output_format?: OutputFormat;
};

type ImageCacheTokens = {
  image_tokens?: number;
  text_tokens?: number;
  cached_image_tokens?: number;
  cached_text_tokens?: number;
};

type ImageTokenDetails = {
  image_tokens?: number;
  text_tokens?: number;
  cached_tokens?: number;
  cache_write_tokens?: number;
  cached_tokens_details?: ImageCacheTokens;
};

type ImageUsage = {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  cached_tokens?: number;
  input_tokens_details?: ImageTokenDetails;
  output_tokens_details?: ImageTokenDetails;
  cached_tokens_details?: ImageCacheTokens;
};

export type ImageResponseMetadata = { reported?: ImageReported; usage?: ImageUsage };

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function member<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return typeof value === 'string' && allowed.includes(value as T) ? value as T : undefined;
}

function counts<K extends string>(value: unknown, keys: readonly K[]): Partial<Record<K, number>> {
  const result: Partial<Record<K, number>> = {};
  const source = record(value);
  for (const key of keys) {
    const count = source?.[key];
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) result[key] = count;
  }
  return result;
}

function nonempty<T extends object>(value: T): T | undefined {
  return Object.keys(value).length ? value : undefined;
}

function cacheTokens(value: unknown): ImageCacheTokens | undefined {
  return nonempty(counts(value, ['image_tokens', 'text_tokens', 'cached_image_tokens', 'cached_text_tokens']));
}

function tokenDetails(value: unknown): ImageTokenDetails | undefined {
  const result: ImageTokenDetails = counts(value, ['image_tokens', 'text_tokens', 'cached_tokens', 'cache_write_tokens']);
  const cached = cacheTokens(record(value)?.cached_tokens_details);
  if (cached) result.cached_tokens_details = cached;
  return nonempty(result);
}

export function imageResponseMetadata(value: unknown): ImageResponseMetadata {
  const source = record(value);
  const reported: ImageReported = {};
  const size = source?.size;
  if (typeof size === 'string' && size === size.trim() && (size === 'auto' || /^[1-9]\d{0,4}x[1-9]\d{0,4}$/.test(size))) reported.size = size;
  const quality = member(source?.quality, ['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'standard', 'hd']);
  const background = member(source?.background, ['auto', 'opaque', 'transparent']);
  if (quality) reported.quality = quality;
  if (background) reported.background = background;
  if (isOutputFormat(source?.output_format)) reported.output_format = source.output_format;

  const rawUsage = record(source?.usage);
  const usage: ImageUsage = counts(rawUsage, ['input_tokens', 'output_tokens', 'total_tokens', 'cached_tokens']);
  const input = tokenDetails(rawUsage?.input_tokens_details);
  const output = tokenDetails(rawUsage?.output_tokens_details);
  const cached = cacheTokens(rawUsage?.cached_tokens_details);
  if (input) usage.input_tokens_details = input;
  if (output) usage.output_tokens_details = output;
  if (cached) usage.cached_tokens_details = cached;
  const result: ImageResponseMetadata = {};
  if (nonempty(reported)) result.reported = reported;
  if (nonempty(usage)) result.usage = usage;
  return result;
}

type ImageErrorCategory =
  | 'invalid_request' | 'authentication' | 'access_denied' | 'content_filter'
  | 'quota' | 'rate_limit' | 'rate_limit_or_quota' | 'remote_error'
  | 'network' | 'invalid_response' | 'response_limit' | 'cancelled' | 'timeout';
export type ImageErrorPhase = 'local' | 'dispatch' | 'response';
type ImageErrorOutcome = 'not_submitted' | 'remote_rejected' | 'ambiguous';

type ErrorContext = {
  phase: ImageErrorPhase;
  outcome: ImageErrorOutcome;
  status?: number;
  retryAfterMs?: number;
  parameter?: string;
  providerCode?: string;
};

const errorParameters = ['model', 'prompt', 'size', 'quality', 'background', 'n', 'output_format', 'output_compression', 'complexity', 'frame_count', 'frame_duration_ms', 'svg', 'svg.model', 'image', 'images', 'mask', 'markup', 'moderation', 'input_fidelity', 'safety_identifier', 'user', 'stream', 'partial_images'];
const requestCodes = ['missing_required_parameter', 'invalid_value', 'invalid_parameter', 'unsupported_parameter', 'unsupported_value', 'unknown_parameter', 'invalid_request_error', 'model_not_found'];

const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

export class ImageRequestError extends Error {
  readonly category: ImageErrorCategory;
  readonly phase: ImageErrorPhase;
  readonly outcome: ImageErrorOutcome;
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly parameter?: string;
  readonly providerCode?: string;

  constructor(category: ImageErrorCategory, message: string, context: ErrorContext) {
    const status = Number.isInteger(context.status) && context.status! >= 100 && context.status! <= 599 ? context.status : undefined;
    const retryAfterMs = Number.isSafeInteger(context.retryAfterMs) && context.retryAfterMs! >= 0 && context.retryAfterMs! <= MAX_RETRY_AFTER_MS
      ? context.retryAfterMs : undefined;
    const guidance = context.outcome === 'not_submitted'
      ? 'No request was submitted. Review the request and configuration.'
      : context.outcome === 'remote_rejected'
        ? 'The service rejected the request.'
        : 'The request may have been processed; completion and any usage are unknown. Check provider usage before deciding whether to submit again.';
    const retry = retryAfterMs === undefined ? '' : ` Provider retry delay: ${retryAfterMs} ms.`;
    const parameter = member(context.parameter, errorParameters);
    const providerCode = member(context.providerCode, requestCodes);
    const detail = `${parameter ? ` Parameter: ${parameter}.` : ''}${providerCode ? ` Code: ${providerCode}.` : ''}${parameter === 'svg.model' ? ' Set svg_model to an available authoring model; SVG also incurs authoring-model charges.' : ''}`;
    super(`[${category}; ${context.phase}; ${context.outcome}${status === undefined ? '' : `; HTTP ${status}`}] ${message}${detail} ${guidance}${retry} The request was not retried.`);
    this.name = category === 'cancelled' ? 'AbortError' : category === 'timeout' ? 'TimeoutError' : 'ImageRequestError';
    this.category = category;
    this.phase = context.phase;
    this.outcome = context.outcome;
    if (status !== undefined) this.status = status;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
    if (parameter) this.parameter = parameter;
    if (providerCode) this.providerCode = providerCode;
  }
}

export function imageCancellation(signal: AbortSignal, phase: ImageErrorPhase): ImageRequestError {
  return cancellationError(signal.reason, phase);
}

export function cancellationError(reason: unknown, phase: ImageErrorPhase): ImageRequestError {
  const timeout = reason instanceof Error && reason.name === 'TimeoutError';
  return new ImageRequestError(timeout ? 'timeout' : 'cancelled', timeout ? 'Image generation timed out.' : 'Image generation was cancelled.', {
    phase, outcome: phase === 'local' ? 'not_submitted' : 'ambiguous',
  });
}

export function imageResponseError(message: string, category: 'invalid_response' | 'response_limit' | 'network' = 'invalid_response'): ImageRequestError {
  return new ImageRequestError(category, message, { phase: 'response', outcome: 'ambiguous' });
}

const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;

export function decodeImage(provider: ImageProvider, image: unknown): Buffer {
  const encoded = record(image)?.b64_json;
  if (typeof encoded !== 'string' || !encoded) throw imageResponseError(`${provider} returned no image data.`);
  const tooLarge = () => imageResponseError(`${provider} image exceeds the 32 MiB limit.`, 'response_limit');
  if (encoded.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) throw tooLarge();
  const size = canonicalBase64Size(encoded);
  if (size === undefined) throw imageResponseError(`${provider} image data is not valid base64.`);
  if (size > MAX_IMAGE_BYTES) throw tooLarge();
  return Buffer.from(encoded, 'base64');
}

function discardBody(response: Response): void {
  void response.body?.cancel().catch(() => {});
}

async function readJson(provider: ImageProvider, response: Response, signal: AbortSignal, maxBytes: number): Promise<unknown> {
  const tooLarge = () => imageResponseError(`${provider} image response exceeds the ${maxBytes / 1024 / 1024} MiB limit.`, 'response_limit');
  if (Number(response.headers.get('content-length')) > maxBytes) {
    discardBody(response);
    throw tooLarge();
  }
  if (!response.body) throw imageResponseError(`${provider} returned no image data.`);

  const reader = response.body.getReader();
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  let buffer = Buffer.allocUnsafe(Math.min(maxBytes, 64 * 1024));
  let size = 0;
  let complete = false;
  try {
    while (true) {
      signal.throwIfAborted();
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch {
        throw imageResponseError(`Could not read the ${provider} image response. Check connectivity.`, 'network');
      }
      signal.throwIfAborted();
      if (chunk.done) {
        complete = true;
        break;
      }
      const length = size + chunk.value.byteLength;
      if (length > maxBytes) throw tooLarge();
      if (length > buffer.length) {
        const expanded = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(length, buffer.length * 2)));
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
  try {
    return JSON.parse(buffer.toString('utf8', 0, size));
  } catch {
    throw imageResponseError(`${provider} returned invalid JSON.`);
  }
}

export async function readImageResponse(
  provider: ImageProvider, response: Response, signal: AbortSignal, maxBytes: number,
): Promise<{ data: unknown[]; metadata: ImageResponseMetadata }> {
  if (signal.aborted) {
    discardBody(response);
    throw imageCancellation(signal, 'response');
  }
  if (!response.ok) throw await imageStatusError(provider, response, signal);
  const value = await readJson(provider, response, signal, maxBytes);
  const data = record(value)?.data;
  if (!Array.isArray(data)) throw imageResponseError(`${provider} returned no image data.`);
  return { data, metadata: imageResponseMetadata(value) };
}

function retryAfter(headers: Headers): number | undefined {
  const raw = headers.get('retry-after');
  if (!raw || raw.length > 64) return undefined;
  let delay: number;
  if (/^\d{1,6}(?:\.\d{1,3})?$/.test(raw)) delay = Math.ceil(Number(raw) * 1000);
  else if (/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(raw)) {
    delay = Math.max(0, Date.parse(raw) - Date.now());
  } else return undefined;
  return Number.isSafeInteger(delay) && delay >= 0 && delay <= MAX_RETRY_AFTER_MS ? delay : undefined;
}

type RejectionCategory = 'content_filter' | 'quota' | 'rate_limit';

function rejectionCategory(value: unknown): RejectionCategory | undefined {
  if (value === 'content_policy_violation' || value === 'image_content_policy_violation' || value === 'moderation_blocked') return 'content_filter';
  if (value === 'insufficient_quota' || value === 'billing_hard_limit_reached') return 'quota';
  if (value === 'rate_limit_exceeded') return 'rate_limit';
  return undefined;
}

async function errorCategory(provider: ImageProvider, response: Response, signal: AbortSignal) {
  const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (type !== 'application/json' && type !== 'application/problem+json') {
    discardBody(response);
    return undefined;
  }
  try {
    const body = await readJson(provider, response, signal, MAX_ERROR_BYTES);
    const error = record(record(body)?.error);
    return {
      category: rejectionCategory(error?.code) ?? rejectionCategory(error?.type),
      parameter: member(error?.param, errorParameters),
      providerCode: member(error?.code, requestCodes) ?? member(error?.type, requestCodes),
    };
  } catch {
    // Error details are optional; a missing, oversized or malformed body must not hide the HTTP status.
    return undefined;
  }
}

export async function imageStatusError(provider: ImageProvider, response: Response, signal: AbortSignal): Promise<ImageRequestError> {
  const details = await errorCategory(provider, response, signal);
  const category = details?.category;
  if (signal.aborted) throw imageCancellation(signal, 'response');
  const status = response.status;
  const context: ErrorContext = {
    phase: 'response', outcome: status >= 500 || status === 408 ? 'ambiguous' : 'remote_rejected',
    status, retryAfterMs: retryAfter(response.headers),
    parameter: details?.parameter, providerCode: details?.providerCode,
  };
  if (status === 401) return new ImageRequestError('authentication', provider === 'OpenAI'
    ? 'OpenAI API authentication was rejected. Check the configured API key.'
    : 'Codex authentication expired or was rejected. Sign in to ChatGPT again.', context);
  if (status === 408) return new ImageRequestError('timeout', `${provider} image request timed out at the service. Check service status.`, context);
  if (status >= 400 && status < 500 && category === 'content_filter') {
    return new ImageRequestError(category, `${provider} rejected the image request through its content filter. Review the prompt and reference images for policy compliance.`, context);
  }
  if (status >= 400 && status < 500 && category === 'quota') {
    return new ImageRequestError(category, provider === 'OpenAI'
      ? 'OpenAI image quota was exhausted. Check API project billing, credits, and spending limits.'
      : 'Codex image quota was exhausted. Check ChatGPT plan usage and allowance.', context);
  }
  if (status >= 400 && status < 500 && category === 'rate_limit') {
    return new ImageRequestError(category, `${provider} image rate limit reached. Wait for the limit to reset before deciding whether to submit again.`, context);
  }
  if (status === 403) return new ImageRequestError('access_denied', provider === 'OpenAI'
    ? 'OpenAI image access was denied for this API project. Check project and model permissions.'
    : 'Codex image access was denied for this ChatGPT account. Check account access and plan eligibility.', context);
  if (status === 429) return new ImageRequestError('rate_limit_or_quota', `${provider} image rate or usage limit reached. Check provider usage and limits.`, context);
  if (status >= 500) return new ImageRequestError('remote_error', `${provider} image service is temporarily unavailable. Check service status.`, context);
  if (status === 400 || status === 422) return new ImageRequestError('invalid_request', `${provider} rejected the image request. Check the identified parameters and model compatibility.`, context);
  return new ImageRequestError('remote_error', `${provider} rejected the image request. Check supported parameters and account access.`, context);
}
