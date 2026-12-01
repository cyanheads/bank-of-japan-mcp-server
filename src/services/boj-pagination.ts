/**
 * @fileoverview Count-based BOJ result continuations tied to a selection and its source revision.
 * @module services/boj-pagination
 */
import { createHash } from 'node:crypto';
import { z } from '@cyanheads/mcp-ts-core';
import { validationError } from '@cyanheads/mcp-ts-core/errors';

const positionSchema = z.tuple([
  z.literal(1),
  z.string(),
  z.string(),
  z.number().int().nonnegative().safe(),
]);
const staleCursor = () =>
  validationError(
    'Start a new request without cursor, then use its next_cursor with the same filters.',
    { reason: 'invalid_cursor' },
  );

/** Hash caller-controlled selections so cursors never contain a copy of the full query. */
export function fingerprint(parts: unknown): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('base64url');
}

/** Read the offset before lookup; verify the returned source generation before emitting the page. */
export function readPosition(cursor: string | undefined, selection: string, legacy?: string) {
  if (!cursor) return { offset: 0, generation: undefined };
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw staleCursor();
  }
  const parsed = positionSchema.safeParse(decoded);
  if (!parsed.success || (parsed.data[1] !== selection && parsed.data[1] !== legacy))
    throw staleCursor();
  return { offset: parsed.data[3], generation: parsed.data[2] };
}

/** Reject a continuation when its source revision has changed. */
export function checkGeneration(
  expected: string | undefined,
  actual: string,
  onMismatch = staleCursor,
) {
  if (expected !== undefined && expected !== actual) throw onMismatch();
}

/** Encode the first unreturned item; a terminal page has a null cursor. */
export function nextPosition(
  selection: string,
  generation: string,
  offset: number,
  total: number,
): string | null {
  return offset < total
    ? Buffer.from(JSON.stringify([1, selection, generation, offset])).toString('base64url')
    : null;
}
