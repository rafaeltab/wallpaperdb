import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  McpSessionIssueFailed,
  T3RuntimeUnavailable,
  t3McpSessionIssuer,
} from '../src/adapters/t3/index.js';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures';

type Request = { path: string; body: Record<string, unknown> };
let directory: string;
let server: Server;
let endpoint: string;
let requests: Request[];
let clients: Set<string>;
let runtimeMode: string;
let pendingCodes: Map<string, string>;
let revokeStatus: number;
let tokenStatus: number;
let decisionOverride: { status: number; body: unknown } | undefined;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'factory-mcp-session-'));
  requests = [];
  clients = new Set();
  runtimeMode = 'full-access';
  pendingCodes = new Map();
  revokeStatus = 200;
  tokenStatus = 200;
  decisionOverride = undefined;
  server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const body =
      request.headers['content-type'] === 'application/x-www-form-urlencoded'
        ? Object.fromEntries(new URLSearchParams(text))
        : JSON.parse(text);
    const path = request.url ?? '';
    requests.push({ path, body });
    const reply = (status: number, value?: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(value === undefined ? '' : JSON.stringify(value));
    };
    if (path === '/oauth/mcp/register') {
      const id = `client-${clients.size + 1}`;
      clients.add(id);
      return reply(201, { client_id: id, client_name: body.client_name });
    }
    if (path === '/oauth/mcp/decision') {
      const { authorization, decision } = body as {
        authorization: Record<string, string>;
        decision: Record<string, string>;
      };
      if (!clients.has(authorization.client_id))
        return reply(400, {
          message: 'This sign-in link names an unknown app. Start the sign-in again from it.',
        });
      if (decisionOverride) return reply(decisionOverride.status, decisionOverride.body);
      if (decision.code !== 'PAIRING-SECRET' || decision.access !== 'full-access')
        return reply(500);
      pendingCodes.set('authorization-code', authorization.code_challenge);
      const redirect = new URL(authorization.redirect_uri);
      redirect.searchParams.set('code', 'authorization-code');
      redirect.searchParams.set('state', authorization.state);
      return reply(200, { redirectTo: redirect.href });
    }
    if (path === '/oauth/mcp/token') {
      const challenge = createHash('sha256').update(String(body.code_verifier)).digest('base64url');
      if (pendingCodes.get(String(body.code)) !== challenge || tokenStatus !== 200)
        return reply(tokenStatus === 200 ? 400 : tokenStatus);
      return reply(200, {
        access_token: 'issued-token',
        token_type: 'Bearer',
        expires_in: 2592000,
        scope: 'orchestration:read orchestration:operate settings:write source-control:write',
      });
    }
    if (path === '/oauth/mcp/revoke') return reply(revokeStatus);
    reply(404);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No controlled address');
  endpoint = `http://127.0.0.1:${address.port}/mcp`;
});
afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
});

async function fakeT3() {
  const binary = join(directory, 't3');
  const calls = join(directory, 'calls');
  const mode = join(directory, 'runtime-mode');
  await writeFile(mode, runtimeMode);
  await writeFile(
    binary,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, authorization: process.env.T3_ACP_MCP_AUTHORIZATION }) + '\\n');
if (args.slice(0, 3).join(' ') === 'auth pairing create')
  console.log(JSON.stringify({ id: 'pairing-id', credential: 'PAIRING-SECRET', label: 'x', scopes: [], expiresAt: '2026-12-07T00:01:00.000Z' }));
else if (args.slice(0, 3).join(' ') === 'auth pairing revoke') console.log('Revoked');
else if (args[0] === 'acp-mcp-call' && args[1] === 'orchestrator_capabilities')
  console.log(JSON.stringify({ structuredContent: { runtimeMode: readFileSync(${JSON.stringify(mode)}, 'utf8') } }));
else process.exit(1);
`,
    { mode: 0o700 }
  );
  return {
    binary,
    issuer: t3McpSessionIssuer({ binary, project: directory, endpoint, now: () => 1000 }),
    calls: async () =>
      (await readFile(calls, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { args: string[]; authorization?: string }),
    setRuntimeMode: (value: string) => writeFile(mode, value),
  };
}

it(
  'registers once, approves with a one-use pairing code and verifies the full-access ceiling',
  drivenAdapterIntegrationTests,
  async () => {
    const t3 = await fakeT3();
    expect(await t3.issuer.issue(undefined)).toEqual({
      clientId: 'client-1',
      token: 'issued-token',
      expiresAt: 1000 + 2592000 * 1000,
    });
    expect(await t3.issuer.issue('client-1')).toMatchObject({ clientId: 'client-1' });
    expect(requests.filter((request) => request.path === '/oauth/mcp/register')).toHaveLength(1);
    const calls = await t3.calls();
    const pairing = calls.find((call) => call.args[2] === 'create');
    expect(pairing?.args).toEqual(expect.arrayContaining(['--ttl', '1m']));
    expect(calls.filter((call) => call.args[2] === 'revoke')).toEqual([]);
    expect(calls.filter((call) => call.args[0] === 'acp-mcp-call')[0]?.authorization).toBe(
      'Bearer issued-token'
    );
  }
);

it(
  'registers again once when T3 no longer knows the retained client',
  drivenAdapterIntegrationTests,
  async () => {
    const t3 = await fakeT3();
    expect(await t3.issuer.issue('forgotten-client')).toMatchObject({ clientId: 'client-1' });
    // The rejected approval left its pairing code unused, so it is revoked.
    expect((await t3.calls()).filter((call) => call.args[2] === 'revoke')).toHaveLength(1);
  }
);

it(
  'revokes a session whose runtime ceiling cannot launch full-access work',
  drivenAdapterIntegrationTests,
  async () => {
    const t3 = await fakeT3();
    await t3.setRuntimeMode('approval-required');
    const failure = await t3.issuer.issue(undefined).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(McpSessionIssueFailed);
    expect(String(failure)).not.toMatch(/issued-token|PAIRING-SECRET|authorization-code/);
    expect(requests.at(-1)).toEqual({ path: '/oauth/mcp/revoke', body: { token: 'issued-token' } });
  }
);

it(
  'keeps credentials out of failures and revokes an unused pairing code',
  drivenAdapterIntegrationTests,
  async () => {
    const t3 = await fakeT3();
    server.removeAllListeners('request');
    server.on('request', (request, response) => {
      if (request.url === '/oauth/mcp/register') {
        response.writeHead(201, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ client_id: 'client-1' }));
        return;
      }
      response.writeHead(503, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ echoed: 'PAIRING-SECRET' }));
    });
    const failure = await t3.issuer.issue(undefined).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(McpSessionIssueFailed);
    expect(failure).toMatchObject({ step: 'approval' });
    expect((failure as Error).cause).toBeUndefined();
    expect(JSON.stringify(failure) + String(failure)).not.toContain('PAIRING-SECRET');
    expect((await t3.calls()).filter((call) => call.args[2] === 'revoke')).toHaveLength(1);
  }
);

it(
  'reuses a client registered by a failed attempt and reports the failing status',
  drivenAdapterIntegrationTests,
  async () => {
    const t3 = await fakeT3();
    tokenStatus = 503;
    const failure = await t3.issuer.issue(undefined).catch((error: unknown) => error);
    expect(failure).toMatchObject({ step: 'token', detail: 'HTTP 503' });
    tokenStatus = 200;
    expect(await t3.issuer.issue(undefined)).toMatchObject({ clientId: 'client-1' });
    expect(requests.filter((request) => request.path === '/oauth/mcp/register')).toHaveLength(1);
  }
);

it(
  'does not register again for approval errors about anything but the client',
  drivenAdapterIntegrationTests,
  async () => {
    const t3 = await fakeT3();
    await t3.issuer.issue(undefined);
    decisionOverride = { status: 400, body: { message: 'The pairing code is unknown or used.' } };
    await expect(t3.issuer.issue('client-1')).rejects.toMatchObject({
      step: 'approval',
      detail: 'HTTP 400',
    });
    expect(requests.filter((request) => request.path === '/oauth/mcp/register')).toHaveLength(1);
  }
);

it('revokes the pairing code after an error redirect', drivenAdapterIntegrationTests, async () => {
  const t3 = await fakeT3();
  await t3.issuer.issue(undefined);
  decisionOverride = {
    status: 200,
    body: { redirectTo: 'http://127.0.0.1/wallpaperdb-factory/mcp-callback?error=access_denied' },
  };
  await expect(t3.issuer.issue('client-1')).rejects.toMatchObject({ step: 'approval' });
  expect((await t3.calls()).filter((call) => call.args[2] === 'revoke')).toHaveLength(1);
});

it('fails a revocation that T3 does not confirm', drivenAdapterIntegrationTests, async () => {
  const t3 = await fakeT3();
  revokeStatus = 500;
  await expect(t3.issuer.revoke('issued-token')).rejects.toMatchObject({
    step: 'revoke',
    detail: 'HTTP 500',
  });
});

it(
  'prefers the client it registered over a stored client that T3 rejected',
  drivenAdapterIntegrationTests,
  async () => {
    const t3 = await fakeT3();
    tokenStatus = 503;
    await expect(t3.issuer.issue('forgotten-client')).rejects.toMatchObject({ step: 'token' });
    tokenStatus = 200;
    expect(await t3.issuer.issue('forgotten-client')).toMatchObject({ clientId: 'client-1' });
    expect(requests.filter((request) => request.path === '/oauth/mcp/register')).toHaveLength(1);
  }
);

it(
  'reports a narrower session that T3 does not confirm revoking',
  drivenAdapterIntegrationTests,
  async () => {
    const t3 = await fakeT3();
    await t3.setRuntimeMode('approval-required');
    revokeStatus = 500;
    const failure = await t3.issuer.issue(undefined).catch((error: unknown) => error);
    expect(failure).toMatchObject({ step: 'verify', detail: 'unrevoked session' });
    expect((failure as Error).cause).toMatchObject({ step: 'verify' });
    expect(String(failure)).not.toMatch(/issued-token|PAIRING-SECRET/);
  }
);

it(
  'issues through the T3 runtime active at each call and reports an unavailable runtime as is',
  drivenAdapterIntegrationTests,
  async () => {
    const t3 = await fakeT3();
    const unavailable = new T3RuntimeUnavailable('state-missing', '/t3/runtime/service-state.json');
    let active: string | undefined;
    const issuer = t3McpSessionIssuer({
      binary: async () => {
        if (!active) throw unavailable;
        return active;
      },
      project: directory,
      endpoint,
      now: () => 1000,
    });

    await expect(issuer.issue(undefined)).rejects.toBe(unavailable);
    active = t3.binary;
    expect(await issuer.issue(undefined)).toMatchObject({ token: 'issued-token' });
    expect((await t3.calls()).map((call) => call.args.slice(0, 3).join(' '))).toEqual([
      'auth pairing create',
      'acp-mcp-call orchestrator_capabilities {}',
    ]);
  }
);

it(
  'names only the exit code or error kind of a failed issue step',
  drivenAdapterIntegrationTests,
  async () => {
    const binary = join(directory, 'failing-t3');
    await writeFile(binary, '#!/bin/sh\necho PAIRING-SECRET >&2\nexit 3\n', { mode: 0o700 });
    const exited = await t3McpSessionIssuer({ binary, project: directory, endpoint, now: () => 1 })
      .issue(undefined)
      .catch((error: unknown) => error);
    expect(exited).toMatchObject({ step: 'pairing', detail: 'exit code 3' });
    expect(String(exited)).not.toMatch(/PAIRING-SECRET/);

    const unreachable = await t3McpSessionIssuer({
      binary,
      project: directory,
      endpoint: 'http://127.0.0.1:9/mcp',
      now: () => 1,
    })
      .issue(undefined)
      .catch((error: unknown) => error);
    expect(unreachable).toMatchObject({ step: 'register', detail: 'TypeError' });
  }
);
