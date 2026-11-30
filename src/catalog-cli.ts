#!/usr/bin/env node
/** Initialize, refresh, or verify the locally persisted BOJ catalog. */
import { config } from '@cyanheads/mcp-ts-core/config';
import { logger } from '@cyanheads/mcp-ts-core/utils';
import { createBojCatalog } from './services/boj-catalog.js';

await logger.initialize(config.logLevel, 'stdio');
const command = process.argv[2];
const controller = new AbortController();
const stop = () => controller.abort();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
const catalog = createBojCatalog();

try {
  if (command === 'init' || command === 'refresh') {
    await catalog.refresh(controller.signal, { force: command === 'refresh' });
  } else if (command !== 'verify') {
    throw new Error('Usage: catalog-cli <init|refresh|verify>');
  }
  const { ready, missing } = await catalog.verify();
  if (missing.length) {
    logger.warning(
      `BOJ catalog has ${ready.length} ready databases. Missing ${missing.join(', ')}.`,
    );
    process.exitCode = 1;
  } else {
    logger.info(`Verified ${ready.length} BOJ catalog databases.`);
  }
} catch (error) {
  logger.error(
    'BOJ catalog command failed.',
    error instanceof Error ? error : new Error(String(error)),
  );
  process.exitCode = 1;
} finally {
  process.removeListener('SIGINT', stop);
  process.removeListener('SIGTERM', stop);
  await catalog.close();
  await logger.close();
}
