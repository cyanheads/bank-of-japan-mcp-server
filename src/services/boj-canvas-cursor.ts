/**
 * @fileoverview Signed positional cursors for immutable views of staged BOJ data.
 * @module services/boj-canvas-cursor
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { validationError } from '@cyanheads/mcp-ts-core/errors';

const signingKey = randomBytes(32);

/** Sign an offset with the cursor kind, tenant, logical request and table generation. */
export function encodeBojCanvasCursor(request: readonly unknown[], offset: number): string {
  const position = String(offset);
  const signature = createHmac('sha256', signingKey)
    .update(JSON.stringify([1, request, position]))
    .digest('base64url');
  return `1.${position}.${signature}`;
}

/** Verify a cursor against the current canvas and request before accepting its position. */
export function decodeBojCanvasCursor(request: readonly unknown[], cursor?: string): number {
  if (cursor === undefined) return 0;
  const match = /^1\.([1-9][0-9]{0,15})\.[A-Za-z0-9_-]{43}$/.exec(cursor);
  const offset = Number(match?.[1]);
  if (match && Number.isSafeInteger(offset)) {
    const expected = encodeBojCanvasCursor(request, offset);
    if (
      expected.length === cursor.length &&
      timingSafeEqual(Buffer.from(expected), Buffer.from(cursor))
    ) {
      return offset;
    }
  }
  throw validationError('Canvas cursor no longer matches this request.', {
    reason: 'invalid_cursor',
    recovery: { hint: 'Restart the request without the cursor.' },
  });
}
