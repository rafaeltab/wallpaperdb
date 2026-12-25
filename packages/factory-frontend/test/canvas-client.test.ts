import { expect, it, vi } from 'vitest';
import {
  fakeV2Server,
  type FactoryV2Command,
  type FactoryV2CommandReceipt,
} from '@wallpaperdb/factory-http-contract';
import { FactoryClient } from '../src/canvas/client.js';
import { drivenAdapterUnitTests } from './helpers/tags.js';

it(
  'reads conditional snapshots, searches, loads versioned details, and executes a fake command',
  drivenAdapterUnitTests,
  async () => {
    const server = fakeV2Server({ epoch: 'ui-test' });
    const client = new FactoryClient(async (path, init) => {
      const response = await server.inject({
        method: init?.method === 'POST' ? 'POST' : 'GET',
        url: String(path),
        headers: { ...Object.fromEntries(new Headers(init?.headers)), host: 'localhost' },
        payload: init?.body ? String(init.body) : undefined,
      });
      return new Response(response.statusCode === 304 ? null : response.body, {
        status: response.statusCode,
        headers: Object.fromEntries(
          Object.entries(response.headers).flatMap(([key, value]) =>
            value === undefined ? [] : [[key, String(value)]]
          )
        ),
      });
    });
    try {
      const board = await client.board();
      expect(board?.meta.dataMode).toBe('fake');
      if (!board) throw new Error('Expected initial snapshot');
      expect(await client.board(undefined, board)).toBeNull();
      const hits = await client.search('');
      expect(hits.hits.length).toBeGreaterThan(0);
      const item = Object.values(board.entities.items)[0];
      expect((await client.details(item)).itemVersion).toBe(item.version);
      const action = Object.values(board.entities.actions).find((a) => a.kind === 'preview-plan');
      if (!action) throw new Error('Expected preview action');
      const receipt = await client.submit(action, { kind: 'preview-plan', payload: {} });
      expect(receipt.state).toBe('accepted');
      expect((await client.receipt(receipt.commandId)).state).toBe('succeeded');
      expect((await client.board())?.meta.currentPlanId).toBeTruthy();
    } finally {
      await server.close();
    }
  }
);

it(
  'reserves commands synchronously and retains an uncertain request for an explicit retry',
  drivenAdapterUnitTests,
  async () => {
    let attempts = 0;
    const bodies: string[] = [];
    const client = new FactoryClient(async (_path, init) => {
      bodies.push(String(init?.body));
      if (++attempts === 1) throw new TypeError('offline');
      return new Response(
        JSON.stringify({ commandId: JSON.parse(bodies[0]).commandId, state: 'succeeded' })
      );
    });
    const action = {
      id: 'action:preview',
      version: '1',
      kind: 'preview-plan',
      targetId: 'factory:main',
      availability: { state: 'available', precondition: 'token', validUntil: null },
    } as const;
    const first = client.submit(action, { kind: 'preview-plan', payload: {} });
    await expect(client.submit(action, { kind: 'preview-plan', payload: {} })).rejects.toThrow(
      /pending/
    );
    await expect(first).rejects.toThrow(/uncertain/i);
    await expect(client.submit(action, { kind: 'preview-plan', payload: {} })).rejects.toThrow(
      /uncertain/i
    );
    await client.retry();
    expect(bodies[1]).toBe(bodies[0]);
  }
);

it(
  'reconciles an uncertain receipt and holds the command until its own terminal receipt',
  drivenAdapterUnitTests,
  async () => {
    const action = {
      id: 'action:preview',
      version: '1',
      kind: 'preview-plan',
      targetId: 'factory:main',
      availability: { state: 'available', precondition: 'token', validUntil: null },
    } as const;
    const posted: FactoryV2Command[] = [];
    const observed: string[] = [];
    const unrelatedCommandId = '435c364d-331b-40ff-b8fb-5d4a9b50f9a3';
    let state: FactoryV2CommandReceipt['state'] = 'running';
    const acceptedAt = '2026-01-01T00:00:00.000Z';
    const receipt = (commandId: string, receiptState: FactoryV2CommandReceipt['state']) =>
      Response.json({
        commandId,
        version: '1',
        actionId: action.id,
        state: receiptState,
        acceptedAt,
        completedAt: receiptState === 'rejected' ? '2026-01-01T00:00:01.000Z' : null,
        reasons: [],
        result: null,
        resultingCursor: null,
      } satisfies FactoryV2CommandReceipt);
    const client = new FactoryClient(async (path, init) => {
      if (init?.method === 'POST') {
        const command: FactoryV2Command = JSON.parse(String(init.body));
        posted.push(command);
        return receipt(command.commandId, posted.length === 1 ? 'uncertain' : 'accepted');
      }
      const commandId = String(path).replace('/api/v2/commands/', '');
      observed.push(String(path));
      return receipt(commandId, commandId === posted[0].commandId ? state : 'rejected');
    });
    const submit = () => client.submit(action, { kind: 'preview-plan', payload: {} });

    const first = await submit();
    expect(first.state).toBe('uncertain');
    await expect(submit()).rejects.toThrow('Resolve the uncertain command');
    await expect(client.reconcile()).resolves.toMatchObject({
      commandId: first.commandId,
      state: 'running',
    });
    await client.receipt(unrelatedCommandId);
    await expect(submit()).rejects.toThrow('Observe its receipt first');
    expect(posted).toHaveLength(1);

    state = 'rejected';
    await client.receipt(first.commandId);
    expect(observed).toEqual([
      `/api/v2/commands/${posted[0].commandId}`,
      `/api/v2/commands/${unrelatedCommandId}`,
      `/api/v2/commands/${posted[0].commandId}`,
    ]);
    const second = await submit();
    expect(second.state).toBe('accepted');
    expect(second.commandId).not.toBe(first.commandId);
    expect(posted).toHaveLength(2);
  }
);

it(
  'creates a v4 command UUID on a private HTTP origin without randomUUID',
  drivenAdapterUnitTests,
  async () => {
    vi.stubGlobal('crypto', { getRandomValues: (bytes: Uint8Array) => bytes.fill(255) });
    let commandId = '';
    const client = new FactoryClient(async (_path, init) => {
      commandId = JSON.parse(String(init?.body)).commandId;
      return new Response(JSON.stringify({ commandId, state: 'succeeded', reasons: [] }));
    });
    try {
      await client.submit(
        {
          id: 'action:preview',
          version: '1',
          kind: 'preview-plan',
          targetId: 'factory:main',
          availability: { state: 'available', precondition: 'current', validUntil: null },
        },
        { kind: 'preview-plan', payload: {} }
      );
      expect(commandId).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff');
    } finally {
      vi.unstubAllGlobals();
    }
  }
);
