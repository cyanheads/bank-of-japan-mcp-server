/**
 * @fileoverview Usage reporting at the stdio server entry point.
 * @module tests/integration/usage-reporting.test
 */
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const run = promisify(execFile);
const cwd = fileURLToPath(new URL('../../', import.meta.url));

async function startServer(flag: string, doNotTrack = '') {
  const child = run('bun', ['--no-env-file', 'run', 'src/index.ts'], {
    cwd,
    env: {
      ...process.env,
      CANVAS_PROVIDER_TYPE: 'none',
      MCP_TRANSPORT_TYPE: 'stdio',
      MCP_USAGE_REPORTING: flag,
      MCP_USAGE_REPORTING_ENDPOINT: '',
      DO_NOT_TRACK: doNotTrack,
      OTEL_ENABLED: 'false',
    },
    timeout: 10_000,
  });
  child.child.stdin?.end();
  return child;
}

describe('usage reporting', () => {
  it.each([
    ['', ''],
    ['false', ''],
    ['true', '1'],
  ])('stays off with opt-in %j and do-not-track %j', async (flag, doNotTrack) => {
    const { stderr } = await startServer(flag, doNotTrack);
    expect(stderr).not.toContain('Usage reporting is on:');
  });

  it('announces the configured endpoint when explicitly enabled', async () => {
    const { stderr } = await startServer('true');
    expect(stderr).toContain(
      'Usage reporting is on: a summary of tool calls goes to https://telemetry.cyanheads.com/v1/reports',
    );
  });

  it('starts with reporting off when the opt-in is invalid', async () => {
    const { stderr } = await startServer('invalid');
    expect(stderr).toContain('Usage reporting is off: MCP_USAGE_REPORTING="invalid"');
    expect(stderr).not.toContain('Usage reporting is on:');
  });
});
