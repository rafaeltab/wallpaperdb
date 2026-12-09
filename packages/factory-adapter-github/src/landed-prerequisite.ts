import { z } from 'zod';
import { command } from '@wallpaperdb/factory-platform';
import { ancestor } from './ancestry.js';
import { landingEvidence } from './landing.js';
import { GitHubAdapterError } from './errors.js';
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const snapshot = z.object({
  data: z.object({
    repository: z.object({
      nameWithOwner: z.literal('rafaeltab/wallpaperdb'),
      defaultBranchRef: z.object({
        name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9/_.-]*$/),
        target: z.object({ oid: sha }),
      }),
      issue: z.object({
        number: z.number().int().positive(),
        state: z.enum(['OPEN', 'CLOSED']),
        closedByPullRequestsReferences: z.object({
          nodes: z
            .array(z.object({ number: z.number().int().positive(), url: z.string() }))
            .max(100),
          pageInfo: z.object({ hasNextPage: z.boolean() }),
        }),
      }),
    }),
  }),
});
export interface LandedPrerequisite {
  readonly issue: number;
  readonly pr: number;
  readonly commit: string;
  readonly url: string;
  readonly branch: string;
  readonly tip: string;
  readonly originalHead?: string;
}
/** Find delivery from a unique closing PR and verify that the current default tip supplies its code. */
export async function landedPrerequisite(
  project: string,
  number: number,
  gh: (args: string[], signal?: AbortSignal) => Promise<unknown>,
  signal?: AbortSignal
): Promise<LandedPrerequisite | null> {
  const repository = snapshot.parse(
    await gh(
      [
        'api',
        'graphql',
        '-f',
        `query=query { repository(owner:"rafaeltab",name:"wallpaperdb") { nameWithOwner defaultBranchRef { name target { ... on Commit { oid } } } issue(number:${number}) { number state closedByPullRequestsReferences(first:100) { nodes { number url } pageInfo { hasNextPage } } } } }`,
      ],
      signal
    )
  ).data.repository;
  const issue = repository.issue;
  if (issue.number !== number)
    throw new GitHubAdapterError({ message: 'Mismatched landed prerequisite' });
  if (issue.state !== 'CLOSED' || issue.closedByPullRequestsReferences.pageInfo.hasNextPage)
    return null;
  const target = repository.defaultBranchRef;
  const landing = await closingPullRequest(
    issue.closedByPullRequestsReferences.nodes,
    target.name,
    gh,
    signal
  );
  if (!landing) return null;
  // Explicit object fetch avoids FETCH_HEAD, tracking ref and working branch
  // races with other admissions. No checkout, reset or operator pin is changed.
  await command(
    'git',
    ['fetch', '--no-tags', '--no-write-fetch-head', 'origin', target.target.oid],
    project,
    signal
  );
  if (!(await ancestor(project, landing.commit, target.target.oid, signal))) return null;
  return {
    issue: number,
    pr: landing.pr,
    commit: landing.commit,
    originalHead: landing.originalHead,
    url: `https://github.com/rafaeltab/wallpaperdb/pull/${landing.pr}`,
    branch: target.name,
    tip: target.target.oid,
  };
}
async function closingPullRequest(
  references: readonly { number: number; url: string }[],
  defaultBranch: string,
  gh: (args: string[], signal?: AbortSignal) => Promise<unknown>,
  signal?: AbortSignal
) {
  const delivered: { pr: number; commit: string; originalHead?: string }[] = [];
  for (const reference of references) {
    const url = `https://github.com/rafaeltab/wallpaperdb/pull/${reference.number}`;
    if (reference.url !== url) throw new GitHubAdapterError({ message: 'Mismatched closing PR' });
    const landing = await landingEvidence(gh, { url, defaultBranch }, signal);
    if (landing) delivered.push({ pr: reference.number, ...landing });
  }
  return delivered.length === 1 ? delivered[0] : null;
}
