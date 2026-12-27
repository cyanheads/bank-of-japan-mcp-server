/** @fileoverview Form-client normalization for optional BOJ selectors. */

/** Empty multi-selects represent omitted filters. Keep nonempty arrays intact for validation. */
export function omitEmptyList(value: unknown) {
  return Array.isArray(value) && value.length === 0 ? undefined : value;
}
