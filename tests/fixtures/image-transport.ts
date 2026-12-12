import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { ImageRequestError } from '../../src/image-response.ts';

export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
export const SECRET = 'private-key private-token private-account private prompt private-request-id';

export function assertSafeError(error: unknown): asserts error is ImageRequestError {
  assert.ok(error instanceof ImageRequestError);
  assert.equal(error.cause, undefined);
  assert.match(error.message, /not retried/);
  for (const field of ['category', 'phase', 'outcome'] as const) assert.ok(error.message.includes(error[field]));
  for (const value of [error.message, String(error.stack), JSON.stringify(error)]) assert.ok(!value.includes('private'));
}

export type ExpectedError = Pick<ImageRequestError, 'category' | 'phase' | 'outcome'> & { name?: string; status?: number };

export function safeError(pattern: RegExp, expected?: ExpectedError) {
  return (error: unknown) => {
    assertSafeError(error);
    assert.match(error.message, pattern);
    if (expected) {
      for (const field of ['category', 'phase', 'outcome', 'status'] as const) assert.equal(error[field], expected[field]);
      if (expected.name) assert.equal(error.name, expected.name);
    }
    return true;
  };
}
