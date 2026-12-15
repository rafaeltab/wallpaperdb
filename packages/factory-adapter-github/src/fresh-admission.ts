import { z } from 'zod';
import { GitHubAdapterError } from './errors.js';
import type {
  FreshAdmissionFacts,
  FreshAdmissionScope,
} from '@wallpaperdb/factory-capabilities/admission';
import { headCheckFacts, headCommitFields, headCheckRollup } from './check-rollup.js';
import { contentBatchSize, fetchContentBatch, type ContentRequest } from './project-sync.js';

type Read = (args: string[], signal?: AbortSignal) => Promise<unknown>;
const complete = z.object({ hasNextPage: z.literal(false) });
const candidate = z.object({
  number: z.number().int().positive(),
  url: z.string(),
  state: z.enum(['OPEN', 'CLOSED']),
  body: z.string(),
  author: z.object({ login: z.string() }),
  labels: z.object({ nodes: z.array(z.object({ name: z.string() })), pageInfo: complete }),
  projectItems: z.object({
    nodes: z.array(
      z.object({
        project: z.object({ number: z.number(), owner: z.object({ login: z.string() }) }),
        fieldValueByName: z.object({ name: z.string() }).nullable(),
      })
    ),
    pageInfo: complete,
  }),
  blockedBy: z.object({
    nodes: z.array(z.object({ number: z.number().int().positive(), url: z.string() })),
    pageInfo: complete,
  }),
});
const blocker = z.object({
  number: z.number().int().positive(),
  url: z.string(),
  state: z.enum(['OPEN', 'CLOSED']),
});
const pull = z.object({
  number: z.number().int().positive(),
  url: z.string(),
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
  headRefOid: z.string().regex(/^[a-f0-9]{40}$/),
  commits: headCheckRollup,
});
const candidateFields =
  'number url state body author { login } labels(first:100) { nodes { name } pageInfo { hasNextPage } } projectItems(first:100) { nodes { project { number owner { ... on User { login } ... on Organization { login } } } fieldValueByName(name:"Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } } } pageInfo { hasNextPage } } blockedBy(first:100) { nodes { number url } pageInfo { hasNextPage } }';
const issueUrl = (number: number) => `https://github.com/rafaeltab/wallpaperdb/issues/${number}`;
const pullUrl = (number: number) => `https://github.com/rafaeltab/wallpaperdb/pull/${number}`;

/**
 * Read the candidate, its direct blockers and their proof pull requests with their
 * current head's check results, uncached. One request serves up to the sync's batch
 * size; incomplete or mismatched content throws.
 */
export async function readFreshAdmission(
  read: Read,
  scope: FreshAdmissionScope,
  blockerNumbers: (native: readonly { number: number }[], body: string) => number[],
  signal?: AbortSignal
): Promise<FreshAdmissionFacts> {
  const requests: ContentRequest[] = [
    { kind: 'Issue', number: scope.issue, fields: candidateFields },
    ...[...new Set(scope.blockers)]
      .filter((number) => number !== scope.issue)
      .map((number) => ({ kind: 'Issue' as const, number, fields: 'number url state' })),
    ...[...new Set(scope.pullRequests)].map((number) => ({
      kind: 'PullRequest' as const,
      number,
      fields: `number url state headRefOid ${headCommitFields}`,
    })),
  ];
  const values = new Map<string, unknown>();
  for (let offset = 0; offset < requests.length; offset += contentBatchSize)
    for (const [key, value] of await fetchContentBatch(
      read,
      requests.slice(offset, offset + contentBatchSize),
      signal
    ))
      values.set(key, value);
  const issue = identified(
    candidate.parse(values.get(`Issue/${scope.issue}`)),
    scope.issue,
    issueUrl,
    'candidate'
  );
  if (issue.blockedBy.nodes.some((item) => item.url !== issueUrl(item.number)))
    throw new GitHubAdapterError({ message: 'Unsupported foreign blocker' });
  return {
    issue: {
      number: issue.number,
      open: issue.state === 'OPEN',
      author: issue.author.login,
      labels: issue.labels.nodes.map((label) => label.name),
      projectStatus: projectStatus(issue),
      blockers: blockerNumbers(issue.blockedBy.nodes, issue.body),
    },
    blockers: requests
      .filter((request) => request.kind === 'Issue' && request.number !== scope.issue)
      .map(({ number }) => {
        const key = `Issue/${number}`;
        const observed = identified(blocker.parse(values.get(key)), number, issueUrl, 'blocker');
        return { number, open: observed.state === 'OPEN' };
      }),
    pullRequests: requests
      .filter((request) => request.kind === 'PullRequest')
      .map(({ number }) => {
        const key = `PullRequest/${number}`;
        const observed = identified(pull.parse(values.get(key)), number, pullUrl, 'pull request');
        const commit = observed.commits.nodes[0]?.commit;
        if (commit && commit.oid !== observed.headRefOid)
          throw new GitHubAdapterError({
            message: 'Admission check results are for another commit',
          });
        return {
          number,
          state: observed.state,
          head: observed.headRefOid,
          checkRuns: headCheckFacts(observed.headRefOid, observed.commits).checkRuns,
        };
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

function projectStatus(issue: z.infer<typeof candidate>) {
  const item = issue.projectItems.nodes.find(
    ({ project }) => project.number === 7 && project.owner.login === 'rafaeltab'
  );
  return item?.fieldValueByName?.name ?? null;
}
