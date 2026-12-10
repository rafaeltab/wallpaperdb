import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { fileStore, sqliteObservationCheckpoints } from '@wallpaperdb/factory-adapter-store';
import { t3Observations } from '@wallpaperdb/factory-adapter-t3';
import {
  initializeState,
  observationCheckpoints,
  stateConnection,
} from '@wallpaperdb/factory-platform';
import { serviceCompositionTests, websocketProtocol } from '@wallpaperdb/factory-test-fixtures';

it.each(['invalid bytes', 'missing entities'] as const)(
  'recovers SQLite T3 metadata with %s without erasing co-located execution claims or resuming from unusable state',
  serviceCompositionTests,
  async (fault) => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-cache-recovery-sqlite-'));
    initializeState(directory);

    let hold = false;
    let release: (() => void) | undefined;
    let resumedFrom: unknown = 'not requested';
    const host = await websocketProtocol((raw, send) => {
      const request = z
        .object({
          _tag: z.string(),
          id: z.string().optional(),
          tag: z.string().optional(),
          payload: z.object({ afterSequence: z.number().optional() }).optional(),
        })
        .parse(raw);
      if (request._tag !== 'Request') return;
      if (request.tag === 'orchestration.getArchivedShellSnapshot') {
        send({
          _tag: 'Exit',
          requestId: request.id,
          exit: { _tag: 'Success', value: { snapshotSequence: 10, threads: [] } },
        });
      } else if (request.tag === 'orchestration.subscribeShell') {
        const reply = () =>
          send({
            _tag: 'Chunk',
            requestId: request.id,
            values: [
              {
                kind: 'snapshot',
                snapshot: {
                  snapshotSequence: 10,
                  threads: [
                    {
                      id: 'unrelated',
                      projectId: 'project',
                      title: 'Unrelated',
                      lineage: { parentThreadId: null },
                      status: 'idle',
                      latestRunId: null,
                      activeRunId: null,
                      blockedOnThreadWait: false,
                      pendingBackgroundTasks: [],
                      pullRequests: [],
                    },
                  ],
                  archivedThreads: [],
                  projects: [],
                },
              },
              { kind: 'synchronized' },
            ],
          });
        if (hold) {
          resumedFrom = request.payload?.afterSequence;
          release = reply;
        } else {
          reply();
        }
      } else {
        throw new Error('No conversation reads are needed for metadata recovery');
      }
    });

    const store = sqliteObservationCheckpoints(directory);
    let inventory: string | undefined;
    const configuration = {
      origin: host.origin,
      checkpoints: {
        read: store.read,
        publish: (
          stream: string,
          revision: number,
          update: Parameters<typeof store.publish>[2]
        ) => {
          if (stream.endsWith(':inventory')) inventory = stream;
          return store.publish(stream, revision, update);
        },
      },
      credential: async () => ({ token: 'controlled-observer', expiresAt: Date.now() + 86400000 }),
      report: () => undefined,
      run: Effect.runPromise,
    };

    const claim = fileStore(directory);
    const intent = {
      id: 'existing-claim',
      issue: 819,
      issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/819',
      base: 'a'.repeat(40),
      branch: 'factory/existing',
      context: '',
      createdAt: 0,
      expectedStage: 'implementation' as const,
    };
    expect(await Effect.runPromise(claim.reserve(intent))).toBe(true);
    expect(await Effect.runPromise(claim.claimLaunch())).toBe(true);

    const first = await t3Observations(configuration);
    let second: Awaited<ReturnType<typeof t3Observations>> | undefined;
    try {
      await vi.waitFor(() => expect(first.inventoryReady()).toBe(true));
      await first.close();
      if (!inventory) throw new Error('Missing inventory checkpoint');
      const streamKey = inventory;
      const before = await Effect.runPromise(store.read(streamKey));
      if (!before) throw new Error('Missing applied inventory');

      expect(
        await Effect.runPromise(
          store.publish(streamKey, before.revision, {
            sequence: before.sequence,
            value: fault === 'invalid bytes' ? 'invalid cached bytes' : before.value,
            replaceEntities: true,
          })
        )
      ).toBe(true);

      hold = true;
      second = await t3Observations(configuration);
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      expect(resumedFrom).toBeUndefined();
      expect(second.inventoryReady()).toBe(false);
      release?.();
      const recovering = second;
      await vi.waitFor(() => expect(recovering.inventoryReady()).toBe(true));

      const persistedRow = stateConnection(directory, (connection) =>
        connection
          .select()
          .from(observationCheckpoints)
          .where(eq(observationCheckpoints.stream, streamKey))
          .get()
      );
      expect(persistedRow).toMatchObject({
        stream: streamKey,
        sequence: 10,
        revision: before.revision + 2,
      });

      expect(await Effect.runPromise(claim.read())).toEqual(intent);
      expect(await Effect.runPromise(claim.claimLaunch())).toBe(false);

      const reopenedClaim = fileStore(directory);
      expect(await Effect.runPromise(reopenedClaim.read())).toEqual(intent);
      expect(await Effect.runPromise(reopenedClaim.claimLaunch())).toBe(false);
    } finally {
      await first.close();
      await second?.close();
      await host.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);
