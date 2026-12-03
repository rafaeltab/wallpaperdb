import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { Effect } from 'effect';
import type { ConflictRequest, RebaseResolver } from '../../capabilities/rebase/index.js';
import { publisher, readRecord } from '../../platform/index.js';
import { Unavailable } from '../../capabilities/job/index.js';
import { restackTitle, t3Restacker } from './restack.js';

export function t3RebaseResolver(
  config: Parameters<typeof t3Restacker>[0] & { directory: string }
): RebaseResolver {
  function recovery({ id, pr, comparison }: ConflictRequest) {
    const { expectedHead, boundary, onto, branch, previousTarget, target } = comparison;
    // The full comparison scopes receipts even when action IDs are reused in other projects.
    const key = createHash('sha256')
      .update(
        JSON.stringify([id, pr, expectedHead, boundary, onto, branch, previousTarget, target])
      )
      .digest('hex');
    const directory = join(config.directory, key);
    const journal = {
      read: (name: string) => readRecord(directory, name),
      write: publisher(directory),
    };
    const agent = t3Restacker(
      config,
      {
        mode: 'managed-conflict',
        id: key,
        number: pr,
        pr: `https://github.com/rafaeltab/wallpaperdb/pull/${pr}`,
        oldHead: expectedHead,
        parent: boundary,
        onto,
        context: JSON.stringify({ branch, previousTarget, target }),
      },
      journal
    );
    const release = () => config.observations?.releaseIdentity(restackTitle(key));
    const observe = Effect.gen(function* () {
      const result = yield* agent.resolve();
      if (result.phase !== 'manual-recovery') return { kind: 'observed', result } as const;
      release();
      return {
        kind: 'failed',
        reason: result.progress ?? 'Managed conflict recovery ended without a usable result',
      } as const;
    });
    return {
      agent,
      observe,
      read: (name: string) => readJournal(() => journal.read(name)),
      release,
    };
  }
  const readJournal = (read: () => Promise<unknown>) =>
    Effect.tryPromise({
      try: read,
      catch: (cause) => new Unavailable({ operation: 'read-managed-conflict', cause }),
    }).pipe(Effect.tapError((error) => Effect.logError(error)));
  const pending = { kind: 'pending' } as const;

  return {
    resolve: (request) =>
      Effect.gen(function* () {
        const { observe, release } = recovery(request);
        const observation = yield* observe;
        if (observation.kind === 'failed') return observation;
        const { result } = observation;
        if (!result.commit || !result.classification) return pending;
        if (result.classification === 'SIMPLE') release();
        return {
          kind: 'resolved',
          head: result.commit,
          classification: result.classification === 'COMPLEX' ? 'complex' : 'simple',
        };
      }),
    review: (request, head) =>
      Effect.gen(function* () {
        const { agent, observe, read, release } = recovery(request);
        if (!(yield* read('review-delivery.json'))) yield* agent.review(head);
        const observation = yield* observe;
        if (observation.kind === 'failed') return observation;
        // A resolution receipt can still be visible before review delivery.
        if (!(yield* read('review-delivery.json'))) return pending;
        const { result } = observation;
        if (!result.commit) return pending;
        release();
        return { kind: 'reviewed', head: result.commit };
      }),
  };
}
