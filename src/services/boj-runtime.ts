/**
 * @fileoverview Shared catalog for the lifetime of one MCP server process.
 * @module services/boj-runtime
 */
import { createBojCatalog } from './boj-catalog.js';

let catalog: ReturnType<typeof createBojCatalog> | undefined;
/** Open storage lazily so a static reference call works on a fresh installation. */
export function getCatalog(): ReturnType<typeof createBojCatalog> {
  catalog ??= createBojCatalog();
  return catalog;
}
/** Wait for any running catalog work to stop before releasing storage. */
export async function closeCatalog() {
  await catalog?.close();
  catalog = undefined;
}
