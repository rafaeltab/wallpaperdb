import { z } from 'zod';
import type {
  FreshAdmissionFacts,
  FreshAdmissionScope,
} from '../../capabilities/admission/index.js';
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
});
const candidateFields =
  'number url state body author { login } labels(first:100) { nodes { name } pageInfo { hasNextPage } } projectItems(first:100) { nodes { project { number owner { ... on User { login } ... on Organization { login } } } fieldValueByName(name:"Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } } } pageInfo { hasNextPage } } blockedBy(first:100) { nodes { number url } pageInfo { hasNextPage } }';
const issueUrl = (number: number) => `https://github.com/rafaeltab/wallpaperdb/issues/${number}`;
const pullUrl = (number: number) => `https://github.com/rafaeltab/wallpaperdb/pull/${number}`;

/**
 * Read the candidate, its direct blockers and their proof pull requests uncached.
 * One request serves up to the sync's batch size; incomplete or mismatched content throws.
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
      fields: 'number url state headRefOid',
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
  const issue = candidate.parse(values.get(`Issue/${scope.issue}`));
  if (issue.number !== scope.issue || issue.url !== issueUrl(issue.number))
    throw new Error('Mismatched admission candidate');
  if (issue.blockedBy.nodes.some((item) => item.url !== issueUrl(item.number)))
    throw new Error('Unsupported foreign blocker');
  const status = issue.projectItems.nodes.find(
    (item) => item.project.number === 7 && item.project.owner.login === 'rafaeltab'
  );
  return {
    issue: {
      number: issue.number,
      open: issue.state === 'OPEN',
      author: issue.author.login,
      labels: issue.labels.nodes.map((label) => label.name),
      projectStatus: status?.fieldValueByName?.name ?? null,
      blockers: blockerNumbers(issue.blockedBy.nodes, issue.body),
    },
    blockers: requests
      .filter((request) => request.kind === 'Issue' && request.number !== scope.issue)
      .map(({ number }) => {
        const observed = blocker.parse(values.get(`Issue/${number}`));
        if (observed.number !== number || observed.url !== issueUrl(number))
          throw new Error('Mismatched admission blocker');
        return { number, open: observed.state === 'OPEN' };
      }),
    pullRequests: requests
      .filter((request) => request.kind === 'PullRequest')
      .map(({ number }) => {
        const observed = pull.parse(values.get(`PullRequest/${number}`));
        if (observed.number !== number || observed.url !== pullUrl(number))
          throw new Error('Mismatched admission pull request');
        return { number, state: observed.state, head: observed.headRefOid };
      }),
  };
}
