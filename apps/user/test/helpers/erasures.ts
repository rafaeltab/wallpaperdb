import { Effect, Layer } from 'effect';
import {
  type ErasureCommand,
  type ErasureReceipt,
  ErasureResults,
  type ErasureStore,
  receiptTokenLimit,
} from '../../src/capabilities/erasure/index.js';

type Mutable<A> = { -readonly [K in keyof A]: A[K] };
type Receipt = Mutable<ErasureReceipt> & { tokens: string[] };
type Fence = {
  attempts: number;
  nextAttemptAt: Date;
  expiresAt: Date | null;
  startedAt: Date;
  ledgerDueAt: Date | null;
  recorded: boolean;
  receipt: Receipt;
};
type Command = Mutable<ErasureCommand> & { dueAt: Date };

/** Each operation is one atomic step, like the production transactions. */
export function controlledErasures() {
  const fences = new Map<string, Fence>();
  const receipts = new Set<Receipt>();
  let commands: Command[] = [];
  let sequence = 0;
  const unfinished = (profileId: string) => {
    const fence = fences.get(profileId);
    return fence && !fence.expiresAt ? fence : undefined;
  };
  const addCommands = (profileId: string, dueAt: Date) => {
    const correlationId = `erasure-${[...receipts].indexOf(fences.get(profileId)?.receipt as Receipt)}`;
    for (const target of ['wallpapers', 'assets'] as const)
      commands.push({
        id: `command-${++sequence}`,
        profileId,
        target,
        correlationId,
        attempts: 0,
        trace: { traceParent: null, traceState: null },
        dueAt,
      });
  };
  const isSettled = (profileId: string) =>
    Boolean(fences.get(profileId)?.expiresAt) &&
    !commands.some((command) => command.profileId === profileId);
  const erase = (profileId: string, now: Date) => {
    const receipt: Receipt = {
      deletedWallpapers: null,
      assetsWithdrawn: false,
      identityDeleted: false,
      completedAt: null,
      tokens: [],
    };
    receipts.add(receipt);
    const fence: Fence = {
      attempts: 0,
      nextAttemptAt: now,
      expiresAt: null,
      startedAt: now,
      ledgerDueAt: now,
      recorded: false,
      receipt,
    };
    fences.set(profileId, fence);
    addCommands(profileId, now);
    return fence;
  };
  const earliest = <A>(items: readonly A[], due: (item: A) => Date) =>
    [...items].sort((a, b) => due(a).getTime() - due(b).getTime())[0];
  const store: ErasureStore = {
    begin: (profileId, now, tokenHash) =>
      Effect.sync(() => {
        const fence = fences.get(profileId) ?? erase(profileId, now);
        if (tokenHash !== undefined)
          fence.receipt.tokens = [tokenHash, ...fence.receipt.tokens].slice(0, receiptTokenLimit);
      }),
    claimLedgerEntry: (now, leaseUntil) =>
      Effect.sync(() => {
        const due = earliest(
          [...fences].flatMap(([profileId, fence]) =>
            fence.ledgerDueAt && fence.ledgerDueAt <= now
              ? [{ profileId, fence, dueAt: fence.ledgerDueAt }]
              : []
          ),
          ({ dueAt }) => dueAt
        );
        if (!due) return null;
        due.fence.ledgerDueAt = leaseUntil;
        const { profileId } = due;
        return { profileId, startedAt: due.fence.startedAt, closing: isSettled(profileId) };
      }),
    postponeLedgerEntry: (profileId, until) =>
      Effect.sync(() => {
        const fence = fences.get(profileId);
        if (fence?.ledgerDueAt) fence.ledgerDueAt = until;
      }),
    ledgerEntryStored: ({ profileId, closing }, now, nextAt) =>
      Effect.sync(() => {
        const fence = fences.get(profileId);
        if (!fence) return;
        fence.recorded = true;
        fence.ledgerDueAt = nextAt;
        if (!isSettled(profileId)) return;
        fence.ledgerDueAt = closing ? null : now;
        if (closing) fence.receipt.completedAt ??= now;
      }),
    replay: ({ profileId, startedAt }, now, fenceUntil) =>
      Effect.sync(() => {
        const existing = fences.get(profileId);
        if (existing) {
          for (const command of commands) if (command.profileId === profileId) command.dueAt = now;
          addCommands(profileId, now);
          if (existing.expiresAt && existing.expiresAt < fenceUntil)
            existing.expiresAt = fenceUntil;
        }
        const fence = existing ?? erase(profileId, now);
        Object.assign(fence, { startedAt, recorded: true, ledgerDueAt: now });
      }),
    openCommands: (profileIds) =>
      Effect.sync(() => commands.filter(({ profileId }) => profileIds.includes(profileId)).length),
    claimIdentityDeletion: (now, leaseUntil) =>
      Effect.sync(() => {
        const due = earliest(
          [...fences].filter(
            ([, fence]) => !fence.expiresAt && fence.recorded && fence.nextAttemptAt <= now
          ),
          ([, fence]) => fence.nextAttemptAt
        );
        if (!due) return null;
        const [profileId, fence] = due;
        const { attempts } = fence;
        Object.assign(fence, { attempts: attempts + 1, nextAttemptAt: leaseUntil });
        return { profileId, attempts };
      }),
    retryIdentityDeletion: (profileId, at) =>
      Effect.sync(() => {
        const fence = unfinished(profileId);
        if (fence) fence.nextAttemptAt = at;
      }),
    confirmIdentityDeletion: (profileId, now, expiresAt) =>
      Effect.sync(() => {
        const fence = unfinished(profileId);
        if (!fence) return;
        fence.expiresAt = expiresAt;
        fence.receipt.identityDeleted = true;
        addCommands(profileId, now);
      }),
    claimCommand: (now, leaseUntil) =>
      Effect.sync(() => {
        const command = earliest(
          commands.filter(
            ({ dueAt, profileId }) => dueAt <= now && fences.get(profileId)?.recorded
          ),
          ({ dueAt }) => dueAt
        );
        if (!command) return null;
        const { dueAt: _dueAt, ...claimed } = command;
        command.attempts++;
        command.dueAt = leaseUntil;
        return claimed;
      }),
    postponeCommand: (commandId, until) =>
      Effect.sync(() => {
        for (const command of commands) if (command.id === commandId) command.dueAt = until;
      }),
    confirmCommand: (confirmation, now) =>
      Effect.sync(() => {
        const command = commands.find(
          ({ id, target }) => id === confirmation.commandId && target === confirmation.target
        );
        const fence = command && fences.get(command.profileId);
        if (!fence) return false;
        commands = commands.filter((open) => open !== command);
        const { receipt } = fence;
        if (confirmation.target === 'assets') receipt.assetsWithdrawn = true;
        else if (!receipt.completedAt)
          receipt.deletedWallpapers =
            (receipt.deletedWallpapers ?? 0) + confirmation.deletedWallpapers;
        if (isSettled(command.profileId)) fence.ledgerDueAt = now;
        return true;
      }),
    replaceCommand: (commandId, retryAt) =>
      Effect.sync(() => {
        const command = commands.find(({ id }) => id === commandId);
        if (!command) return false;
        Object.assign(command, { id: `command-${++sequence}`, dueAt: retryAt });
        return true;
      }),
    receipt: (tokenHash) =>
      Effect.sync(() => {
        const found = [...receipts].find(({ tokens }) => tokens.includes(tokenHash));
        if (!found) return null;
        const { tokens: _tokens, ...receipt } = found;
        return receipt;
      }),
    removeExpired: (now, completedBefore) =>
      Effect.sync(() => {
        for (const [profileId, { expiresAt, ledgerDueAt }] of fences)
          if (
            expiresAt &&
            expiresAt <= now &&
            !ledgerDueAt &&
            !commands.some((command) => command.profileId === profileId)
          )
            fences.delete(profileId);
        for (const receipt of receipts)
          if (
            receipt.completedAt &&
            receipt.completedAt <= completedBefore &&
            ![...fences.values()].some((fence) => fence.receipt === receipt)
          )
            receipts.delete(receipt);
      }),
  };
  return { store, isErased: async (profileId: string) => fences.has(profileId) };
}

/** For tests in which no answer to an erasure command arrives. */
export const noErasureResults = Layer.succeed(ErasureResults, {
  confirmed: () => Effect.die('Unexpected erasure confirmation'),
  refused: () => Effect.succeed('ignored'),
});
