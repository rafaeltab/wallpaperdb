import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import {
  T3RuntimeUnavailable,
  managedMcpAuthorization,
  t3PermissionObservations,
  type McpAuthorization,
  type McpSessionIssuer,
} from '../src/adapters/t3/index.js';
import { factoryServer, type RuntimeHealth } from '../src/http/index.js';
import { drivenAdapterIntegrationTests, drivingAdapterUnitTests } from './helpers/tags.js';

const day = 86400000;
let directory: string;
let now: number;
let issued: { clientId: string | undefined }[];
let revoked: string[];
let failIssue: boolean | Error;
let reports: unknown[];

const issuer: McpSessionIssuer = {
  async issue(clientId) {
    issued.push({ clientId });
    if (failIssue)
      throw failIssue instanceof Error ? failIssue : new Error('controlled issue failure');
    return {
      clientId: clientId ?? 'client-1',
      token: `token-${issued.length}`,
      expiresAt: now + 30 * day,
    };
  },
  async revoke(token) {
    revoked.push(token);
  },
};
const credential = () =>
  managedMcpAuthorization({
    directory: join(directory, 'mcp'),
    endpoint: 'http://127.0.0.1:3773/mcp',
    issuer,
    report: (error) => reports.push(error),
    now: () => now,
  });

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'factory-mcp-credential-'));
  now = Date.now();
  issued = [];
  revoked = [];
  failIssue = false;
  reports = [];
});
afterEach(() => rm(directory, { recursive: true, force: true }));

it(
  'issues one private session on first use and reuses it after restart',
  drivenAdapterIntegrationTests,
  async () => {
    const first = credential();
    const headers = await Promise.all([first.current(), first.current()]);
    expect(headers).toEqual(['Bearer token-1', 'Bearer token-1']);
    expect((await stat(join(directory, 'mcp'))).mode & 0o777).toBe(0o700);
    expect((await stat(join(directory, 'mcp', 'session'))).mode & 0o777).toBe(0o600);
    expect(await credential().current()).toBe('Bearer token-1');
    expect(issued).toEqual([{ clientId: undefined }]);
  }
);

it(
  'renews a day before expiry with the retained client and revokes the replaced session',
  drivenAdapterIntegrationTests,
  async () => {
    const running = credential();
    await running.current();
    now += 29.5 * day;
    expect(await running.current()).toBe('Bearer token-2');
    expect(issued).toEqual([{ clientId: undefined }, { clientId: 'client-1' }]);
    expect(revoked).toEqual(['token-1']);
    expect(await credential().current()).toBe('Bearer token-2');
  }
);

it(
  'replaces a rejected session once, sharing the replacement between concurrent rejections',
  drivenAdapterIntegrationTests,
  async () => {
    const running = credential();
    await running.current();
    now += 60000;
    const replacements = await Promise.all([
      running.rejected('Bearer token-1'),
      running.rejected('Bearer token-1'),
    ]);
    expect(replacements).toEqual(['Bearer token-2', 'Bearer token-2']);
    expect(await running.rejected('Bearer token-1')).toBe('Bearer token-2');
    expect(issued).toHaveLength(2);
    expect(revoked).toEqual(['token-1']);
  }
);

it(
  'backs off after an issue failure and reports it without the cause reaching callers',
  drivenAdapterIntegrationTests,
  async () => {
    failIssue = true;
    const running = credential();
    await expect(running.current()).rejects.toThrow('Unable to provision a T3 MCP session');
    await expect(running.current()).rejects.toThrow('backing off');
    expect(issued).toHaveLength(1);
    expect(running.health()).toEqual({ state: 'failing', since: now });
    expect(reports).toHaveLength(1);
    failIssue = false;
    now += 60000;
    expect(await running.current()).toBe('Bearer token-2');
    running.observed(true);
    expect(running.health()).toEqual({ state: 'ok' });
  }
);

it(
  'backs off without reporting MCP authentication failing while the T3 runtime is unavailable',
  drivenAdapterIntegrationTests,
  async () => {
    failIssue = new T3RuntimeUnavailable('state-missing', '/t3/runtime/service-state.json');
    const running = credential();
    await expect(running.current()).rejects.toThrow('Unable to provision a T3 MCP session');
    await expect(running.current()).rejects.toThrow('backing off');
    expect(issued).toHaveLength(1);
    expect(running.health()).toEqual({ state: 'ok' });
    expect(reports).toEqual([failIssue]);
    failIssue = false;
    now += 60000;
    expect(await running.current()).toBe('Bearer token-2');
  }
);

it('ignores a stored session for another endpoint', drivenAdapterIntegrationTests, async () => {
  await credential().current();
  const file = join(directory, 'mcp', 'session');
  const stored = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify({ ...stored, endpoint: 'http://127.0.0.1:1/mcp' }));
  expect(await credential().current()).toBe('Bearer token-2');
});

it(
  'recovers an MCP call rejected with 401 through one reissue',
  drivenAdapterIntegrationTests,
  async () => {
    const binary = join(directory, 't3');
    await writeFile(
      binary,
      `#!/usr/bin/env node
if (process.env.T3_ACP_MCP_AUTHORIZATION === 'Bearer token-2') {
  console.log(JSON.stringify({ structuredContent: { runtimeMode: 'full-access', providers: [] } }));
} else {
  console.error('AcpMcpBridgeError: T3 Code MCP endpoint responded with HTTP 401.');
  process.exit(1);
}
`,
      { mode: 0o700 }
    );
    const authorization = credential();
    const config = {
      binary,
      project: directory,
      mcpEndpoint: 'http://127.0.0.1:3773/mcp',
      mcpAuthorization: authorization,
    };
    await authorization.current();
    now += 60000;
    const probe = () => Effect.runPromise(t3PermissionObservations(config));
    expect(await probe()).toEqual({ 't3-orchestration': 'granted' });
    expect(revoked).toEqual(['token-1']);
    expect(authorization.health()).toEqual({ state: 'ok' });

    // A replacement that is rejected too fails the call without another reissue.
    now += 60000;
    await authorization.rejected('Bearer token-2');
    expect(await probe()).toEqual({ 't3-orchestration': 'missing' });
    expect(issued).toHaveLength(3);
    expect(authorization.health()).toMatchObject({ state: 'failing' });
  }
);

it('reports persistent MCP authentication failure in health', drivingAdapterUnitTests, async () => {
  let state: ReturnType<McpAuthorization['health']> = { state: 'ok' };
  const app = factoryServer({ close: async () => undefined } as never, undefined, {
    t3Mcp: () => state,
  });
  try {
    expect((await app.inject('/health')).json()).toEqual({ status: 'ok' });
    state = { state: 'failing', since: Date.parse('2026-12-07T00:00:00.000Z') };
    const response = await app.inject('/health');
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      status: 'degraded',
      t3Mcp: { state: 'authentication-failing', since: '2026-12-07T00:00:00.000Z' },
    });
  } finally {
    await app.close();
  }
});

it(
  'reports MCP authentication and the T3 runtime together in health',
  drivingAdapterUnitTests,
  async () => {
    let mcp: ReturnType<McpAuthorization['health']> = { state: 'ok' };
    let runtime: RuntimeHealth = {
      state: 'available',
      binary: '/t3/runtime/versions/1.2.3/t3',
    };
    const app = factoryServer({ close: async () => undefined } as never, undefined, {
      t3Mcp: () => mcp,
      t3Runtime: async () => runtime,
    });
    try {
      expect((await app.inject('/health')).json()).toEqual({ status: 'ok', t3Runtime: runtime });

      mcp = { state: 'failing', since: Date.parse('2026-12-07T00:00:00.000Z') };
      runtime = {
        state: 'unavailable',
        reason: 'state-missing',
        path: '/t3/runtime/service-state.json',
      };
      const both = await app.inject('/health');
      expect(both.statusCode).toBe(503);
      expect(both.json()).toEqual({
        status: 'degraded',
        t3Mcp: { state: 'authentication-failing', since: '2026-12-07T00:00:00.000Z' },
        t3Runtime: runtime,
      });

      mcp = { state: 'ok' };
      expect((await app.inject('/health')).json()).toEqual({
        status: 'degraded',
        t3Runtime: runtime,
      });
    } finally {
      await app.close();
    }
  }
);

it(
  'keeps using the unexpired session when renewal fails',
  drivenAdapterIntegrationTests,
  async () => {
    const running = credential();
    await running.current();
    now += 29.2 * day;
    failIssue = true;
    expect(await running.current()).toBe('Bearer token-1');
    expect(await running.current()).toBe('Bearer token-1');
    expect(issued).toHaveLength(2);
    expect(running.health()).toEqual({ state: 'ok' });
    now += day;
    await expect(running.current()).rejects.toThrow('Unable to provision');
    expect(running.health()).toMatchObject({ state: 'failing' });
  }
);

it(
  'reissues a rejected session even while another caller loads the credential',
  drivenAdapterIntegrationTests,
  async () => {
    const running = credential();
    await running.current();
    now += 60000;
    const restarted = credential();
    const loading = restarted.current();
    const replacement = restarted.rejected('Bearer token-1');
    expect(await loading).toBe('Bearer token-1');
    expect(await replacement).toBe('Bearer token-2');
  }
);

it(
  'keeps serving a cached session after its file is removed and reissues on the next start',
  drivenAdapterIntegrationTests,
  async () => {
    const running = credential();
    await running.current();
    await rm(join(directory, 'mcp'), { recursive: true });
    expect(await running.current()).toBe('Bearer token-1');
    expect(await credential().current()).toBe('Bearer token-2');
  }
);

it(
  'renews a short-lived session halfway through instead of on every call',
  drivenAdapterIntegrationTests,
  async () => {
    const shortIssuer: McpSessionIssuer = {
      ...issuer,
      async issue(clientId) {
        issued.push({ clientId });
        return { clientId: 'client-1', token: `token-${issued.length}`, expiresAt: now + 3600000 };
      },
    };
    const running = managedMcpAuthorization({
      directory: join(directory, 'short'),
      endpoint: 'http://127.0.0.1:3773/mcp',
      issuer: shortIssuer,
      report: () => undefined,
      now: () => now,
    });
    await running.current();
    now += 60000;
    await running.current();
    expect(issued).toHaveLength(1);
    now += 1800000;
    expect(await running.current()).toBe('Bearer token-2');
  }
);

it(
  'does not mark health failing when a caller stops waiting for a reissue',
  drivenAdapterIntegrationTests,
  async () => {
    let release: () => void = () => undefined;
    let settled: Promise<unknown> = Promise.resolve();
    const slow: McpSessionIssuer = {
      ...issuer,
      issue(clientId) {
        if (!issued.length) return issuer.issue(clientId);
        settled = new Promise<void>((resolve) => (release = resolve)).then(() =>
          issuer.issue(clientId)
        );
        return settled as ReturnType<McpSessionIssuer['issue']>;
      },
    };
    const binary = join(directory, 't3');
    await writeFile(
      binary,
      `#!/usr/bin/env node
console.error('AcpMcpBridgeError: T3 Code MCP endpoint responded with HTTP 401.');
process.exit(1);
`,
      { mode: 0o700 }
    );
    const authorization = managedMcpAuthorization({
      directory: join(directory, 'slow'),
      endpoint: 'http://127.0.0.1:3773/mcp',
      issuer: slow,
      report: () => undefined,
      now: () => now,
    });
    await authorization.current();
    now += 60000;
    // The probe gives up while the reissue after its 401 is still running.
    const observed = await Effect.runPromise(
      t3PermissionObservations({
        binary,
        project: directory,
        mcpEndpoint: 'http://127.0.0.1:3773/mcp',
        mcpAuthorization: authorization,
        timeoutMs: 5000,
      })
    );
    expect(observed).toEqual({ 't3-orchestration': 'unverified' });
    release();
    await settled;
    expect(await authorization.current()).toBe('Bearer token-2');
    expect(authorization.health()).toEqual({ state: 'ok' });
  }
);

it(
  'handles a failed reissue for a caller that already stopped waiting',
  drivenAdapterIntegrationTests,
  async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', record);
    try {
      const running = credential();
      await running.current();
      now += 60000;
      failIssue = true;
      await expect(running.rejected('Bearer token-1', AbortSignal.abort())).rejects.toThrow();
      await vi.waitFor(() => expect(issued).toHaveLength(2), { timeout: 1000, interval: 5 });
      await setImmediate();
      expect(unhandled).toEqual([]);
      expect(issued).toHaveLength(2);
    } finally {
      process.off('unhandledRejection', record);
    }
  }
);
