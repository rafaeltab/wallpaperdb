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
type Fence = { attempts: number; nextAttemptAt: Date; expiresAt: Date | null; receipt: Receipt };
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
  const earliest = <A>(items: readonly A[], due: (item: A) => Date) =>
    [...items].sort((a, b) => due(a).getTime() - due(b).getTime())[0];
  const store: ErasureStore = {
    begin: (profileId, now, tokenHash) =>
      Effect.sync(() => {
        let fence = fences.get(profileId);
        if (!fence) {
          const receipt: Receipt = {
            deletedWallpapers: null,
            assetsWithdrawn: false,
            identityDeleted: false,
            completedAt: null,
            tokens: [],
          };
          receipts.add(receipt);
          fence = { attempts: 0, nextAttemptAt: now, expiresAt: null, receipt };
          fences.set(profileId, fence);
          addCommands(profileId, now);
        }
        if (tokenHash !== undefined)
          fence.receipt.tokens = [tokenHash, ...fence.receipt.tokens].slice(0, receiptTokenLimit);
      }),
    claimIdentityDeletion: (now, leaseUntil) =>
      Effect.sync(() => {
        const due = earliest(
          [...fences].filter(([, fence]) => !fence.expiresAt && fence.nextAttemptAt <= now),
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
          commands.filter(({ dueAt }) => dueAt <= now),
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
        if (confirmation.target === 'wallpapers')
          receipt.deletedWallpapers =
            (receipt.deletedWallpapers ?? 0) + confirmation.deletedWallpapers;
        else receipt.assetsWithdrawn = true;
        if (fence.expiresAt && !commands.some(({ profileId }) => profileId === command.profileId))
          receipt.completedAt = now;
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
        for (const [profileId, { expiresAt }] of fences)
          if (
            expiresAt &&
            expiresAt <= now &&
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
