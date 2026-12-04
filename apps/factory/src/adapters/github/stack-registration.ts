import { Effect } from 'effect';
import { z } from 'zod';
import { type Issues, Unavailable } from '../../capabilities/job/index.js';
import { contextualPromise } from './context.js';
import { landingEvidence } from './landing.js';
import { readStacks, writeStack } from './stacks.js';

type Gh = Parameters<typeof readStacks>[0];
type Register = NonNullable<Issues['registerStack']>;
type Publication = Parameters<Register>[0];
type Registration =
  | { kind: 'registered' | 'standalone' | 'unregistered' }
  | { kind: 'write'; members: readonly number[]; stack?: number };

const pullSchema = z.object({
  number: z.number().int().positive(),
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
  isCrossRepository: z.boolean(),
  headRefName: z.string(),
  headRefOid: z.string().regex(/^[a-f0-9]{40}$/),
  baseRefName: z.string(),
});

export function stackRegistration(gh: Gh): Register {
  return (publication) => {
    const fields = { parent: publication.parent.pr, topic: publication.topic.pr };
    return contextualPromise({
      try: async (signal) => {
        let current = await observe(gh, publication, signal);
        let failure: unknown;
        // A failed request may have committed the write or overlapped another writer.
        // Try once more only when a fresh comparison calls for a write.
        for (let attempt = 0; attempt < 2 && current.kind === 'write'; attempt++) {
          try {
            await writeStack(gh, current.members, signal, current.stack);
          } catch (cause) {
            signal.throwIfAborted();
            failure = cause;
          }
          current = await observe(gh, publication, signal);
        }
        if (current.kind === 'write')
          throw new Error('GitHub did not confirm stack registration', { cause: failure });
        return current.kind;
      },
      catch: (cause) => new Unavailable({ operation: 'register-native-stack', cause }),
    }).pipe(
      Effect.tap((result) =>
        result === 'unregistered'
          ? Effect.logWarning('Native stack registration could not confirm the PR order', fields)
          : Effect.void
      ),
      Effect.tapError((error) =>
        Effect.logWarning('Native stack registration failed', { ...fields, error })
      ),
      Effect.withSpan('factory.github.register-native-stack')
    );
  };
}

async function observe(
  gh: Gh,
  { parent, topic }: Publication,
  signal: AbortSignal
): Promise<Registration> {
  const groups = await readStacks(gh, [parent.pr, topic.pr], signal);
  const readPull = async (pr: number) =>
    pullSchema.parse(
      await gh(
        [
          'pr',
          'view',
          String(pr),
          '--repo',
          'rafaeltab/wallpaperdb',
          '--json',
          Object.keys(pullSchema.shape).join(','),
        ],
        signal
      )
    );
  const lower = await readPull(parent.pr);
  const upper = await readPull(topic.pr);
  if (
    lower.number !== parent.pr ||
    lower.isCrossRepository ||
    lower.headRefName !== parent.branch ||
    upper.number !== topic.pr ||
    upper.isCrossRepository ||
    upper.state !== 'OPEN' ||
    upper.headRefName !== topic.branch ||
    upper.headRefOid !== topic.head
  )
    return { kind: 'unregistered' };
  if (lower.state === 'MERGED' && upper.baseRefName === 'main') {
    const landed = await landingEvidence(
      gh,
      { ...lower, url: `https://github.com/rafaeltab/wallpaperdb/pull/${parent.pr}` },
      signal
    );
    if (landed?.branch === 'main') return { kind: 'standalone' };
  }
  if (lower.state !== 'OPEN' || upper.baseRefName !== parent.branch)
    return { kind: 'unregistered' };
  if (groups.length === 0) return { kind: 'write', members: [parent.pr, topic.pr] };
  if (
    groups.some(({ pull_requests }) =>
      pull_requests.some(
        ({ number }, index) => number === parent.pr && pull_requests[index + 1]?.number === topic.pr
      )
    )
  )
    return { kind: 'registered' };
  const [group] = groups;
  if (groups.length === 1 && group.pull_requests.at(-1)?.number === parent.pr)
    return { kind: 'write', members: [topic.pr], stack: group.number };
  return { kind: 'unregistered' };
}
