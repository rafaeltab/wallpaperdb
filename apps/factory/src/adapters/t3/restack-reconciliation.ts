import { z } from 'zod';
import type { Resolution } from '../../capabilities/restack/index.js';
import { responseShape } from './response.js';

export interface RecoveryJournal {
  read(name: string): Promise<unknown | null>;
  write(name: string, value: unknown): Promise<boolean>;
}
const entry = z
  .object({
    index: z.number().int().positive(),
    phase: z.enum(['resolve', 'review']),
    kind: z.enum(['state', 'migration', 'manual']),
    attempts: z.number().int().nonnegative(),
    migrated: z.boolean(),
    threadId: z.string(),
    runId: z.string().nullable(),
    ordinal: z.number().int().nonnegative(),
    progress: z.string(),
  })
  .strict();
type Entry = z.infer<typeof entry>;
type Worker = { threadId: string; runId: string | null; ordinal: number; acknowledged: boolean };
type BudgetDecision = Pick<Entry, 'kind' | 'attempts' | 'migrated' | 'progress'>;

function nextBudget(
  previous: Entry | null,
  phase: Entry['phase'],
  acknowledged: boolean,
  migration: boolean | undefined,
  limit: number
): BudgetDecision {
  const { attempts, migrated } = previous ?? { attempts: 0, migrated: false };
  const failedMigration =
    previous?.kind === 'migration' &&
    previous.phase === phase &&
    acknowledged &&
    migration !== false;
  if (failedMigration || (migration && migrated)) {
    return {
      kind: 'manual',
      attempts,
      migrated,
      progress: 'Recovery response migration failed; manual intervention required',
    };
  }
  if (migration) {
    return {
      kind: 'migration',
      attempts,
      migrated: true,
      progress: 'Migrating recovery response to version 1',
    };
  }
  if (attempts >= limit) {
    return {
      kind: 'manual',
      attempts,
      migrated,
      progress: 'Recovery reconciliation attempt limit reached; manual intervention required',
    };
  }
  return {
    kind: 'state',
    attempts: attempts + 1,
    migrated,
    progress: `Recovery reconciliation attempt ${attempts + 1} of ${limit}`,
  };
}

export const reconciliationMarker = (id: string, index: number) =>
  `Restack reconciliation ${id}:${index}.`;

/** Immutable sequential intentions reserve the operation-wide budget before an
 * at-most-once delivery claim. Unknown sends wait for their actual instruction. */
export function recoveryReconciliation(
  journal: RecoveryJournal,
  operation: {
    id: string;
    subject: number;
    scope: string;
    onto: string;
    context: string;
    mode?: 'review' | 'managed-conflict';
  },
  limit: number,
  canSend: (threadId: string, runId: string | null, ordinal: number) => Promise<boolean>,
  send: (threadId: string, prompt: string, signal?: AbortSignal) => Promise<unknown>
) {
  const current = async () => {
    let previous: Entry | null = null;
    for (let index = 1; ; index++) {
      const saved = await journal.read(`reconciliation-${index}.json`);
      if (!saved) return previous;
      previous = entry.parse(saved);
      if (previous.index !== index) throw new Error('Invalid recovery reconciliation sequence');
    }
  };
  const cancelled = async (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    return !!(await journal.read('cancelled.json'));
  };
  const reserve = async (proposal: Entry) => {
    const name = `reconciliation-${proposal.index}.json`;
    await journal.write(name, proposal);
    // A competing reservation may own this index.
    return entry.parse(await journal.read(name));
  };
  const requiresReview = (phase: Entry['phase']) =>
    phase === 'review' || operation.mode === 'review';
  const display = (value: Entry): Resolution => ({
    threadId: value.threadId,
    bindingAvailable: true,
    phase:
      value.kind === 'manual'
        ? 'manual-recovery'
        : requiresReview(value.phase)
          ? 'reviewing'
          : 'resolving',
    active: value.kind !== 'manual',
    progress: value.progress,
  });
  const prompt = (value: Entry) => {
    const reason =
      value.kind === 'migration'
        ? 'Your response format is obsolete or unsupported. Migrate once to version 1.'
        : 'Reconcile the inconsistent current recovery state.';
    const review = requiresReview(value.phase)
      ? 'Complete fresh independent Standards, Spec and Defects review; reviewed must match checked.'
      : 'Preserve the required resolution classification and include fresh reviewed evidence whenever this operation requires review.';
    const classification =
      value.phase === 'resolve'
        ? operation.mode === 'managed-conflict'
          ? 'Put <RESTACK>SIMPLE</RESTACK> or <RESTACK>COMPLEX</RESTACK> on the first line of the same final response as the JSON receipt. Factory determines the applicable review from that classification.'
          : 'Report a separate <RESTACK>SIMPLE</RESTACK> or <RESTACK>COMPLEX</RESTACK> classification before the JSON; classification never waives review.'
        : '';
    return `Factory instruction ${operation.id}:${value.phase}. ${reconciliationMarker(operation.id, value.index)} ${reason} Continue only this operation in this owning thread and worktree. Do not rebase again, publish, choose another base or stack, implement another issue, expand scope or add test seams. Do not clean Git or discard unrelated work. Reconcile actual external outcomes before effects; preserve retained decisions, worktrees and publication ownership. Only ${operation.scope} is authorized. Verify the exact intended comparison ${operation.onto}, clean current HEAD and applicable local checks. ${review} ${classification} Return the latest coherent shared state only after its requirements pass; never invent successful checks or accept missing review evidence. Otherwise leave incomplete. Shared TypeScript response contract:\n\`\`\`typescript\n${responseShape}\n\`\`\`\nUse jobId=${JSON.stringify(operation.id)}, implemented=${JSON.stringify(String(operation.subject))}, base=${JSON.stringify(operation.onto)}. Context: ${operation.context}`;
  };
  const deliver = async (value: Entry, ordinal: number, signal?: AbortSignal) => {
    if (value.kind === 'manual' || (await cancelled(signal))) return;
    if (!(await canSend(value.threadId, value.runId, ordinal))) return;
    if (await cancelled(signal)) return;
    if (!(await journal.write(`reconciliation-send-${value.index}.json`, { ...value, ordinal })))
      return;
    // Cancellation after the claim cannot authorize a repeat delivery on restart.
    if (await cancelled(signal)) return;
    await send(value.threadId, prompt(value), signal);
  };
  const reconcilePending = async (previous: Entry, worker: Worker, signal?: AbortSignal) => {
    if (await journal.read(`reconciliation-send-${previous.index}.json`)) return true;
    // A newer run may overtake an unsent intention without recovering its spent attempt.
    if (previous.runId !== worker.runId) return false;
    // The fresh provider ordinal may differ from a legacy count for the same run.
    await deliver(previous, worker.ordinal, signal);
    return true;
  };
  return {
    current,
    advance: async (
      phase: Entry['phase'],
      worker: Worker,
      migration: boolean | undefined,
      signal?: AbortSignal
    ): Promise<Resolution> => {
      if (await cancelled(signal))
        return {
          phase: 'manual-recovery',
          active: false,
          progress: 'Recovery cancelled; retained for manual recovery',
        };
      const previous = await current();
      if (previous) {
        if (previous.kind === 'manual') return display(previous);
        if (previous.threadId !== worker.threadId) {
          const stopped = await reserve({
            ...previous,
            index: previous.index + 1,
            kind: 'manual',
            progress: 'Recovery owning worker changed; manual recovery required',
          });
          return display(stopped);
        }
        if (
          previous.phase === phase &&
          !worker.acknowledged &&
          (await reconcilePending(previous, worker, signal))
        )
          return display(previous);
      }

      const saved = await reserve({
        ...nextBudget(previous, phase, worker.acknowledged, migration, limit),
        index: previous ? previous.index + 1 : 1,
        phase,
        threadId: worker.threadId,
        runId: worker.runId,
        ordinal: worker.ordinal,
      });
      await deliver(saved, saved.ordinal, signal);
      return display(saved);
    },
  };
}
