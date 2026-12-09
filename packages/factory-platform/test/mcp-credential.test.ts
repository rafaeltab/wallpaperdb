import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  fileMcpAuthorization,
  mcpAuthenticationHealthTracker,
  MissingMcpAuthorization,
} from '../src/index.js';
import { drivenAdapterIntegrationTests, functionalDetailTests } from './helpers/tags.js';

it(
  'reads a trimmed authorization header from a regular file and never reissues on rejection',
  drivenAdapterIntegrationTests,
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'factory-platform-mcp-'));
    try {
      const file = join(dir, 'auth');
      await writeFile(file, '  Bearer test-token  \n', { mode: 0o600 });
      const auth = fileMcpAuthorization(file);
      expect(await auth.current()).toBe('Bearer test-token');
      expect(await auth.rejected('Bearer test-token')).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
);

it(
  'throws MissingMcpAuthorization when the authorization file is empty or whitespace-only',
  drivenAdapterIntegrationTests,
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'factory-platform-mcp-empty-'));
    try {
      const file = join(dir, 'auth');
      await writeFile(file, '   \n', { mode: 0o600 });
      const auth = fileMcpAuthorization(file);
      await expect(auth.current()).rejects.toThrow(MissingMcpAuthorization);
      await expect(auth.current()).rejects.toThrow('T3 MCP authorization file is empty');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
);

it(
  'throws MissingMcpAuthorization when the authorization path is not a regular file',
  drivenAdapterIntegrationTests,
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'factory-platform-mcp-dir-'));
    try {
      const auth = fileMcpAuthorization(dir);
      await expect(auth.current()).rejects.toThrow(MissingMcpAuthorization);
      await expect(auth.current()).rejects.toThrow('T3 MCP authorization must be a regular file');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
);

it(
  'rejects immediately when current is called with an aborted signal',
  drivenAdapterIntegrationTests,
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'factory-platform-mcp-abort-'));
    try {
      const file = join(dir, 'auth');
      await writeFile(file, 'Bearer test-token', { mode: 0o600 });
      const controller = new AbortController();
      controller.abort(new Error('cancelled-read'));
      const auth = fileMcpAuthorization(file);
      await expect(auth.current(controller.signal)).rejects.toThrow('cancelled-read');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
);

it(
  'tracks MCP authentication health across failing and recovered observations',
  functionalDetailTests,
  () => {
    let clock = 1000;
    const tracker = mcpAuthenticationHealthTracker(() => clock);
    expect(tracker.health()).toEqual({ state: 'ok' });

    tracker.observed(false);
    expect(tracker.health()).toEqual({ state: 'failing', since: 1000 });

    clock = 2500;
    tracker.observed(false);
    expect(tracker.health()).toEqual({ state: 'failing', since: 1000 });

    tracker.observed(true);
    expect(tracker.health()).toEqual({ state: 'ok' });

    clock = 5000;
    tracker.observed(false);
    expect(tracker.health()).toEqual({ state: 'failing', since: 5000 });
  }
);
