import {
  ImageRequestError, cancellationError, imageCancellation, readImageResponse,
  type ImageErrorPhase, type ImageProvider, type ImageResponseMetadata,
} from './image-response.ts';

type PreparedRequest<T> = {
  url: string;
  headers: Record<string, string>;
  body: string | FormData;
  maxResponseBytes: number;
  decode(data: readonly unknown[], metadata: ImageResponseMetadata): T;
};

export function localImageError(message: string, category: 'invalid_request' | 'authentication' = 'invalid_request'): ImageRequestError {
  return new ImageRequestError(category, message, { phase: 'local', outcome: 'not_submitted' });
}

export async function sendImageRequest<T>(
  provider: ImageProvider,
  signal: AbortSignal,
  fetcher: typeof fetch,
  prepare: () => PreparedRequest<T>,
): Promise<T> {
  let phase: ImageErrorPhase = 'local';
  try {
    signal.throwIfAborted();
    const { url, headers: fields, body, maxResponseBytes, decode } = prepare();
    const headers = new Headers(fields);
    if (typeof body === 'string') headers.set('Content-Type', 'application/json');
    signal.throwIfAborted();

    phase = 'dispatch';
    const response = await fetcher(url, {
      method: 'POST', headers, body, signal, redirect: 'error',
    });
    phase = 'response';
    const { data, metadata } = await readImageResponse(provider, response, signal, maxResponseBytes);
    signal.throwIfAborted();
    const result = decode(data, metadata);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    if (signal.aborted) throw imageCancellation(signal, phase);
    if (phase !== 'dispatch' && error instanceof ImageRequestError) throw error;
    if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
      throw cancellationError(error, phase);
    }
    if (phase === 'local') throw localImageError(`${provider} image request failed. Check the request parameters and credentials.`);
    throw new ImageRequestError('network', `${provider} image request failed. Check connectivity.`, { phase, outcome: 'ambiguous' });
  }
}
