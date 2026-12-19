import type { SelectedIssuesAndPullRequests } from '@wallpaperdb/github-sdk';
import { command } from '@wallpaperdb/factory-platform';
import { ancestor } from './ancestry.js';
import { contentOf, readSelection, UnreadItem } from './content-reads.js';
import { landingEvidence } from './landing.js';
import type { SdkSend } from './sdk-requests.js';
import { GitHubAdapterError } from './errors.js';

const closureFields = ['closedByPullRequestsReferences', 'state', 'url'] as const;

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
  send: SdkSend,
  signal?: AbortSignal
): Promise<LandedPrerequisite | null> {
  const { issues, defaultBranch } = await readSelection(
    send,
    { issues: { numbers: [number], fields: closureFields }, defaultBranch: true },
    signal
  );
  const found = issues.get(number);
  if (found instanceof UnreadItem && found.reason === 'incomplete-read') return null;
  const issue = contentOf(issues, number);
  if (issue.url !== `https://github.com/rafaeltab/wallpaperdb/issues/${number}`)
    throw new GitHubAdapterError({ message: 'Mismatched landed prerequisite' });
  if (issue.state !== 'CLOSED') return null;
  const target = landingTarget(defaultBranch);
  const landing = await closingPullRequest(
    issue.closedByPullRequestsReferences.filter(({ state }) => state !== 'CLOSED'),
    target.name,
    send,
    signal
  );
  if (!landing) return null;
  // Explicit object fetch avoids FETCH_HEAD, tracking ref and working branch
  // races with other admissions. No checkout, reset or operator pin is changed.
  await command(
    'git',
    ['fetch', '--no-tags', '--no-write-fetch-head', 'origin', target.oid],
    project,
    signal
  );
  if (!(await ancestor(project, landing.commit, target.oid, signal))) return null;
  return {
    issue: number,
    pr: landing.pr,
    commit: landing.commit,
    originalHead: landing.originalHead,
    url: `https://github.com/rafaeltab/wallpaperdb/pull/${landing.pr}`,
    branch: target.name,
    tip: target.oid,
  };
}

function landingTarget(branch: SelectedIssuesAndPullRequests<never, never>['defaultBranch']) {
  if (branch && /^[A-Za-z0-9][A-Za-z0-9/_.-]*$/.test(branch.name)) return branch;
  throw new GitHubAdapterError({ message: 'The default branch cannot be verified' });
}

async function closingPullRequest(
  references: readonly { number: number; url: string }[],
  defaultBranch: string,
  send: SdkSend,
  signal?: AbortSignal
) {
  const delivered: { pr: number; commit: string; originalHead?: string }[] = [];
  for (const reference of references) {
    const url = `https://github.com/rafaeltab/wallpaperdb/pull/${reference.number}`;
    if (reference.url !== url) throw new GitHubAdapterError({ message: 'Mismatched closing PR' });
    const landing = await landingEvidence(send, { url, defaultBranch }, signal);
    if (landing) delivered.push({ pr: reference.number, ...landing });
  }
  return delivered.length === 1 ? delivered[0] : null;
}
