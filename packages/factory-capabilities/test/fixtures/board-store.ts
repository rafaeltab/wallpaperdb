import { Effect } from 'effect';
import type { BoardRecord, BoardStore, CommandRecord } from '../../src/capabilities/board/index.js';
import { Unavailable } from '../../src/capabilities/job/index.js';

export function controlledBoardStoreHarness(initial?: {
  record?: BoardRecord;
  commands?: CommandRecord[];
  planBases?: Record<string, NonNullable<CommandRecord['basis']>>;
}) {
  let saved: BoardRecord | undefined = initial?.record;
  const commands = new Map<string, CommandRecord>(
    (initial?.commands ?? []).map((record) => [record.request.commandId, record])
  );
  const executionClaims = new Set<string>(
    (initial?.commands ?? [])
      .filter((record) => record.receipt.state === 'running')
      .map((record) => record.request.commandId)
  );
  const planBases = new Map<string, NonNullable<CommandRecord['basis']>>(
    Object.entries(initial?.planBases ?? {})
  );
  let failAcceptOnce = false;
  let failClaimOnce = false;
  let rejectSaveOnce = false;

  const store: BoardStore = {
    read: () => Effect.sync(() => saved),
    save: (record, expectedCursor) =>
      Effect.sync(() => {
        if (rejectSaveOnce) {
          rejectSaveOnce = false;
          return false;
        }
        if ((saved?.snapshot.cursor ?? null) !== expectedCursor) return false;
        saved = record;
        return true;
      }),
    command: (id) => Effect.sync(() => commands.get(id)),
    accept: (record) =>
      Effect.gen(function* () {
        if (failAcceptOnce) {
          failAcceptOnce = false;
          commands.set(record.request.commandId, record);
          return yield* Effect.fail(new Unavailable({ operation: 'accept', cause: 'uncertain' }));
        }
        if (commands.has(record.request.commandId)) return false;
        if (
          record.request.kind === 'retry' &&
          [...commands.values()].some(
            (existing) =>
              existing.request.kind === 'retry' &&
              existing.request.actionId === record.request.actionId &&
              existing.request.precondition === record.request.precondition &&
              (executionClaims.has(existing.request.commandId) ||
                existing.receipt.state !== 'rejected' ||
                !['stale-action', 'interrupted-before-start'].includes(
                  existing.receipt.reasons[0]?.code ?? ''
                ))
          )
        ) {
          return false;
        }
        commands.set(record.request.commandId, record);
        const result = record.receipt.result;
        if (record.basis && result && 'planId' in result) {
          planBases.set(result.planId, record.basis);
        }
        return true;
      }),
    claim: (record) =>
      Effect.gen(function* () {
        if (failClaimOnce) {
          failClaimOnce = false;
          executionClaims.add(record.request.commandId);
          commands.set(record.request.commandId, record);
          return yield* Effect.fail(new Unavailable({ operation: 'claim', cause: 'uncertain' }));
        }
        const existing = commands.get(record.request.commandId);
        if (existing?.receipt.state !== 'accepted') return false;
        executionClaims.add(record.request.commandId);
        commands.set(record.request.commandId, record);
        return true;
      }),
    finish: (record) =>
      Effect.gen(function* () {
        if (!commands.has(record.request.commandId)) {
          return yield* Effect.fail(
            new Unavailable({
              operation: 'v2-store',
              cause: new Error('Missing command responsibility'),
            })
          );
        }
        commands.set(record.request.commandId, record);
        const result = record.receipt.result;
        if (record.basis && result && 'planId' in result) {
          planBases.set(result.planId, record.basis);
        }
      }),
    interruptPending: (reasons, at) =>
      Effect.sync(() => {
        for (const [id, record] of commands.entries()) {
          if (record.receipt.state === 'accepted') {
            commands.set(id, {
              ...record,
              receipt: {
                ...record.receipt,
                version: `${record.receipt.version}-restart`,
                state: 'rejected',
                completedAt: at,
                reasons: [reasons.unstarted],
              },
            });
          } else if (record.receipt.state === 'running') {
            commands.set(id, {
              ...record,
              receipt: {
                ...record.receipt,
                version: `${record.receipt.version}-restart`,
                state: 'uncertain',
                reasons: [reasons.started],
              },
            });
          }
        }
      }),
    planBasis: (id) =>
      Effect.sync(() => {
        const direct = planBases.get(id);
        if (direct) return direct;
        return (
          [...commands.values()].find(
            (record) =>
              record.receipt.result &&
              'planId' in record.receipt.result &&
              record.receipt.result.planId === id
          )?.basis ?? undefined
        );
      }),
  };

  return {
    store,
    commands,
    failNextAccept() {
      failAcceptOnce = true;
    },
    failNextClaim() {
      failClaimOnce = true;
    },
    rejectNextSave() {
      rejectSaveOnce = true;
    },
  };
}

export function controlledBoardStore(initial?: {
  record?: BoardRecord;
  commands?: CommandRecord[];
  planBases?: Record<string, NonNullable<CommandRecord['basis']>>;
}): BoardStore {
  return controlledBoardStoreHarness(initial).store;
}
