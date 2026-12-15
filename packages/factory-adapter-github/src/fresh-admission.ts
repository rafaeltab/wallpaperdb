import type {
  FreshAdmissionFacts,
  FreshAdmissionScope,
} from '@wallpaperdb/factory-capabilities/admission';
import type { Issue, SelectedPullRequest } from '@wallpaperdb/github-sdk';
import { headCheckFacts } from './check-rollup.js';
import { contentBatchSize, contentOf, readSelection } from './content-reads.js';
import { chosenOption, onProject } from './project-status.js';
import type { SdkSend } from './sdk-requests.js';
import { GitHubAdapterError } from './errors.js';

const issueFields = [
  'author',
  'blockedBy',
  'body',
  'labels',
  'number',
  'projectItems',
  'state',
  'url',
] as const;
const pullRequestFields = ['headRefOid', 'number', 'state', 'statusCheckRollup', 'url'] as const;
const issueUrl = (number: number) => `https://github.com/rafaeltab/wallpaperdb/issues/${number}`;
const pullUrl = (number: number) => `https://github.com/rafaeltab/wallpaperdb/pull/${number}`;

type AdmissionIssue = Pick<Issue, (typeof issueFields)[number]>;
type AdmissionPull = Pick<SelectedPullRequest, (typeof pullRequestFields)[number]>;

/**
 * Read the candidate, its direct blockers and their proof pull requests with their
 * current head's check results, uncached. One request serves up to the sync's batch
 * size; incomplete or mismatched content throws.
 */
export async function readFreshAdmission(
  send: SdkSend,
  scope: FreshAdmissionScope,
  blockerNumbers: (native: readonly { number: number }[], body: string) => number[],
  signal?: AbortSignal
): Promise<FreshAdmissionFacts> {
  const blockers = [...new Set(scope.blockers)].filter((number) => number !== scope.issue);
  const wantedIssues = [scope.issue, ...blockers];
  const wantedPulls = [...new Set(scope.pullRequests)];
  const issues = new Map<number, AdmissionIssue | Error>();
  const pulls = new Map<number, AdmissionPull | Error>();
  const total = wantedIssues.length + wantedPulls.length;
  for (let offset = 0; offset < total; offset += contentBatchSize) {
    const end = offset + contentBatchSize;
    const found = await readSelection(
      send,
      {
        issues: { numbers: wantedIssues.slice(offset, end), fields: issueFields },
        pullRequests: {
          numbers: wantedPulls.slice(
            Math.max(0, offset - wantedIssues.length),
            Math.max(0, end - wantedIssues.length)
          ),
          fields: pullRequestFields,
        },
      },
      signal,
      ['Status']
    );
    for (const [number, issue] of found.issues) issues.set(number, issue);
    for (const [number, pull] of found.pullRequests) pulls.set(number, pull);
  }
  const observedIssue = (number: number, subject: string) =>
    identified(contentOf(issues, number), number, issueUrl, subject);
  const issue = observedIssue(scope.issue, 'candidate');
  if (issue.blockedBy.some((item) => item.url !== issueUrl(item.number)))
    throw new GitHubAdapterError({ message: 'Unsupported foreign blocker' });
  return {
    issue: {
      number: issue.number,
      open: issue.state === 'OPEN',
      author: issue.author?.login ?? '',
      labels: issue.labels.map((label) => label.name),
      projectStatus: projectStatus(issue),
      blockers: blockerNumbers(issue.blockedBy, issue.body),
    },
    blockers: blockers.map((number) => ({
      number,
      open: observedIssue(number, 'blocker').state === 'OPEN',
    })),
    pullRequests: wantedPulls.map((number) => {
      const observed = identified(contentOf(pulls, number), number, pullUrl, 'pull request');
      const { headRefOid: head, state, statusCheckRollup: rollup } = observed;
      if (rollup?.commit && rollup.commit.oid !== head)
        throw new GitHubAdapterError({ message: 'Admission check results are for another commit' });
      return { number, state, head, checkRuns: headCheckFacts(head, rollup).checkRuns };
    }),
  };
}

/** GitHub answered for the item that was asked for. */
function identified<T extends { number: number; url: string }>(
  observed: T,
  number: number,
  url: (number: number) => string,
  subject: string
): T {
  if (observed.number !== number || observed.url !== url(number))
    throw new GitHubAdapterError({ message: `Mismatched admission ${subject}` });
  return observed;
}

function projectStatus(issue: AdmissionIssue) {
  const item = issue.projectItems.find(onProject);
  return item ? (chosenOption(item, 'Status')?.name ?? null) : null;
}
