import { Effect } from 'effect';
import { z } from 'zod';
import { Unavailable } from '../../capabilities/job/index.js';
import { validBranchName, type RebaseHosting } from '../../capabilities/rebase/index.js';
import { contextualPromise } from './context.js';
import { rebaseChecks, checkRollup } from './checks.js';

const branch = z.string().refine(validBranchName);
const head = z.string().regex(/^[a-f0-9]{40}$/);
const comparison = z.object({
  number: z.number().int().positive(),
  url: z.string().url(),
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
  isCrossRepository: z.boolean(),
  headRefName: branch,
  headRefOid: head,
  baseRefName: branch,
  baseRefOid: head,
  statusCheckRollup: checkRollup,
});

export function githubRebaseHosting(
  gh: (args: string[], signal?: AbortSignal) => Promise<unknown>
): RebaseHosting {
  return {
    observe: (pr) =>
      contextualPromise({
        try: async (signal) => {
          const pull = comparison.parse(
            await gh(
              [
                'pr',
                'view',
                String(pr),
                '--repo',
                'rafaeltab/wallpaperdb',
                '--json',
                Object.keys(comparison.shape).join(','),
              ],
              signal
            )
          );
          if (
            pull.number !== pr ||
            pull.url !== `https://github.com/rafaeltab/wallpaperdb/pull/${pr}`
          )
            throw new Error('Mismatched managed rebase PR');
          return {
            pr,
            url: pull.url,
            open: pull.state === 'OPEN',
            sameRepository: !pull.isCrossRepository,
            branch: pull.headRefName,
            head: pull.headRefOid,
            target: pull.baseRefName,
            targetHead: pull.baseRefOid,
            checks: rebaseChecks(pull.statusCheckRollup),
          };
        },
        catch: (cause) => new Unavailable({ operation: 'observe-rebase-pull', cause }),
      }).pipe(Effect.withSpan('factory.github.observe-rebase-pull')),
    retarget: (pr, branch) =>
      contextualPromise({
        try: async (signal) => {
          await gh(
            ['pr', 'edit', String(pr), '--repo', 'rafaeltab/wallpaperdb', '--base', branch],
            signal
          );
        },
        catch: (cause) => new Unavailable({ operation: 'retarget-rebase-pull', cause }),
      }).pipe(Effect.withSpan('factory.github.retarget-rebase-pull')),
  };
}
