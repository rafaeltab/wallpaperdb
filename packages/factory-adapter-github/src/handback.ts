import { Effect } from 'effect';
import {
  plannedForAdmission,
  Unavailable,
  type Issues,
} from '@wallpaperdb/factory-capabilities/job';
import type { Issue } from '@wallpaperdb/github-sdk';
import { answered, issueContent, UnreadItem } from './content-reads.js';
import { readProjectStatus } from './project-status.js';
import { matchingPullRequests } from './pull-request-search.js';
import type { SdkSend } from './sdk-requests.js';
import { GitHubAdapterError } from './errors.js';

const repo = 'rafaeltab/wallpaperdb';
const dependencyFields = ['body', 'number', 'state', 'url'] as const;
type DependencyIssue = Pick<Issue, (typeof dependencyFields)[number]>;

export function dependencyHandback(
  send: SdkSend,
  blockers: (native: readonly { number: number }[], body: string) => number[]
): Pick<Issues, 'validateDependencies' | 'verifyHandback'> {
  const read = async (number: number, signal: AbortSignal) => {
    const issue = await issueContent(send, number, dependencyFields, signal);
    if (issue.url !== `https://github.com/${repo}/issues/${number}`)
      throw new GitHubAdapterError({ message: 'Mismatched dependency issue' });
    return issue;
  };
  const edges = async (issue: DependencyIssue, signal: AbortSignal) => {
    const native = await readNativeBlockers(send, issue.number, signal);
    return blockers(native, issue.body);
  };
  const effect = <A>(operation: string, work: (signal: AbortSignal) => Promise<A>) =>
    Effect.tryPromise({ try: work, catch: (cause) => new Unavailable({ operation, cause }) }).pipe(
      Effect.tapError((error) => Effect.logError(error)),
      Effect.withSpan(`factory.github.${operation}`)
    );
  return {
    validateDependencies: (intent, dependencies) =>
      effect('validate-dependencies', async (signal) => {
        const visited = new Set<number>();
        const visiting = new Set<number>();
        const visit = async (number: number): Promise<boolean> => {
          if (number === intent.issue || visiting.has(number)) return false;
          if (visited.has(number)) return true;
          if (visited.size + visiting.size >= 1000)
            throw new GitHubAdapterError({
              message: 'Dependency graph exceeds verification bound',
            });
          const issue = await read(number, signal);
          visiting.add(number);
          for (const blocker of await edges(issue, signal))
            if (!(await visit(blocker))) return false;
          visiting.delete(number);
          visited.add(number);
          return true;
        };
        try {
          for (const dependency of dependencies)
            if (!(await visit(Number(dependency)))) return 'cycle' as const;
          return 'valid' as const;
        } catch (cause) {
          if (cause instanceof UnreadItem && cause.reason === 'not-found')
            return 'invalid' as const;
          throw cause;
        }
      }),
    verifyHandback: (intent, dependencies) =>
      effect('verify-dependency-handback', async (signal) => {
        const issue = await read(intent.issue, signal);
        if (issue.state !== 'OPEN') return false;
        const recorded = await edges(issue, signal);
        if (!dependencies.every((number) => recorded.includes(Number(number)))) return false;
        if (!plannedForAdmission(await readProjectStatus(send, intent.issue, issue.url, signal)))
          return false;
        const prs = await matchingPullRequests(
          send,
          { head: intent.branch },
          ['headRefName', 'state', 'url'],
          signal
        );
        return prs.every(
          (pr) =>
            /^https:\/\/github.com\/rafaeltab\/wallpaperdb\/pull\/[1-9][0-9]*$/.test(pr.url) &&
            pr.headRefName === intent.branch &&
            pr.state === 'CLOSED'
        );
      }),
  };
}

const withoutDependencies: ReadonlySet<number> = new Set([404, 410, 422]);

export async function readNativeBlockers(
  send: SdkSend,
  number: number,
  signal: AbortSignal
): Promise<readonly { number: number }[]> {
  const result = await send('readIssueBlockedBy', (read, options) => read(number, options), {
    signal,
  });
  if (!result.ok && 'status' in result.failure && withoutDependencies.has(result.failure.status))
    return [];
  return answered(result);
}
