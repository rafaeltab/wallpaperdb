import { Effect, Fiber, Queue, Semaphore } from 'effect';
import { z } from 'zod';
import { Unavailable } from '@wallpaperdb/factory-capabilities/job';
import { GitHubAdapterError } from './errors.js';
import type {
  CollectedObservation,
  Facts,
  IssueObservation,
  ObservationSource,
  PullObservation,
} from '@wallpaperdb/factory-capabilities/observe';
import { command } from '@wallpaperdb/factory-platform';

type GitHubRead = (args: string[], signal?: AbortSignal) => Promise<unknown>;

import { blockerNumbers } from './implementation.js';
import { type ProjectSynchronizationOptions, projectSynchronization } from './project-sync.js';
import { readStackLanding } from './stacks.js';

const number = z.number().int().positive();
const page = z.object({ hasNextPage: z.literal(false) });
const connection = <T extends z.ZodTypeAny>(node: T) =>
  z.object({ nodes: z.array(node), pageInfo: page });
const ref = z.object({ number, url: z.string().url() });
const user = z.object({
  id: z.string(),
  login: z.string(),
  name: z.string().nullable().default(null),
  avatarUrl: z.string().url().nullable(),
  url: z.string().url(),
});
const label = z.object({
  id: z.string(),
  name: z.string(),
  color: z.string().regex(/^[a-f0-9]{6}$/i),
});
const choice = z.object({ name: z.string(), optionId: z.string().optional() });
const check = z.object({
  __typename: z.string(),
  id: z.string(),
  name: z.string().optional(),
  context: z.string().optional(),
  status: z.string().optional(),
  state: z.string().optional(),
  conclusion: z.string().nullable().optional(),
  detailsUrl: z.string().nullable().optional(),
  targetUrl: z.string().nullable().optional(),
  startedAt: z.string().nullable().optional(),
  completedAt: z.string().nullable().optional(),
});
const userFields = 'id login name avatarUrl url';
const labelFields = 'id name color';
const pull = ref.extend({
  title: z.string().optional(),
  isDraft: z.boolean().optional(),
  updatedAt: z.string().optional(),
  mergeable: z.enum(['MERGEABLE', 'CONFLICTING', 'UNKNOWN']).optional(),
  labels: connection(label).optional(),
  reviewRequests: connection(
    z.object({ requestedReviewer: z.object({ __typename: z.string() }).passthrough().nullable() })
  ).optional(),
  __typename: z.literal('PullRequest'),
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
  headRefOid: z.string().regex(/^[a-f0-9]{40}$/),
  headRefName: z.string(),
  baseRefOid: z.string().regex(/^[a-f0-9]{40}$/),
  baseRefName: z.string(),
  mergedAt: z.string().datetime().nullish(),
  mergeCommit: z.object({ oid: z.string().regex(/^[a-f0-9]{40}$/) }).nullish(),
  reviews: connection(
    z.object({
      state: z.string(),
      commit: z.object({ oid: z.string() }).nullable(),
      author: user.nullable().optional(),
      submittedAt: z.string().nullable().optional(),
    })
  ),
  reviewDecision: z.enum(['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED']).nullable(),
  closingIssuesReferences: connection(ref),
  commits: z.object({
    nodes: z.array(
      z.object({
        commit: z.object({
          oid: z.string(),
          statusCheckRollup: z
            .object({ state: z.string(), contexts: connection(check).optional() })
            .nullable(),
        }),
      })
    ),
  }),
});
const associationPull = ref.extend({
  __typename: z.literal('PullRequest'),
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
});
type PullAssociationState = z.infer<typeof associationPull>;
type AssociatedPull = PullAssociationState & {
  linkedIssues: readonly number[];
  crossReferencedIssues: readonly number[];
};
// Rich PR connections beneath issue timelines multiply GraphQL cost. Hydrate each PR once.
const associationFields = '__typename number url state';
const schema = z.object({
  data: z.object({
    repository: z.object({
      issue: z.object({
        number,
        url: z.string().url(),
        title: z.string(),
        updatedAt: z.string().optional(),
        body: z.string(),
        state: z.enum(['OPEN', 'CLOSED']),
        parent: ref.nullable(),
        author: z.object({ login: z.string() }),
        labels: connection(
          z.object({ name: z.string(), id: z.string().optional(), color: z.string().optional() })
        ),
        assignees: connection(
          z.object({
            login: z.string(),
            id: z.string().optional(),
            name: z.string().nullable().optional(),
            avatarUrl: z.string().nullable().optional(),
            url: z.string().optional(),
          })
        ),
        comments: z.object({ totalCount: z.number().int().nonnegative() }),
        projectItems: connection(
          z.object({
            project: z.object({
              title: z.string(),
              id: z.string().optional(),
              number: z.number(),
              owner: z.object({ login: z.string() }),
            }),
            priority: choice.nullable(),
            size: choice.nullable(),
            fieldValueByName: choice.nullable(),
          })
        ),
        closedByPullRequestsReferences: connection(associationPull),
        timelineItems: connection(
          z.object({
            source: z.union([associationPull, z.object({ __typename: z.literal('Issue') })]),
          })
        ),
      }),
    }),
  }),
});
const issueMetadata = schema.shape.data.shape.repository.shape.issue.omit({
  closedByPullRequestsReferences: true,
  timelineItems: true,
});
const issuePresentationFields = `author { login } parent { number url } labels(first:100) { nodes { ${labelFields} } pageInfo { hasNextPage } } assignees(first:100) { nodes { ${userFields} } pageInfo { hasNextPage } } comments { totalCount } projectItems(first:100) { nodes { project { id title number owner { ... on User { login } ... on Organization { login } } } priority:fieldValueByName(name:"Priority") { ... on ProjectV2ItemFieldSingleSelectValue { name optionId } } size:fieldValueByName(name:"Size") { ... on ProjectV2ItemFieldSingleSelectValue { name optionId } } fieldValueByName(name:"Status") { ... on ProjectV2ItemFieldSingleSelectValue { name optionId } } } pageInfo { hasNextPage } }`;
const issueFields = `number url title updatedAt body state ${issuePresentationFields}`;
const issuePullFields = `closedByPullRequestsReferences(first:100,includeClosedPrs:true) { nodes { ${associationFields} } pageInfo { hasNextPage } } timelineItems(first:100,itemTypes:[CROSS_REFERENCED_EVENT]) { nodes { ... on CrossReferencedEvent { source { ... on PullRequest { ${associationFields} } ... on Issue { __typename } } } } pageInfo { hasNextPage } }`;
type IssueMetadata = z.infer<typeof issueMetadata>;

function projectFacts(
  items: IssueMetadata['projectItems']['nodes']
): Pick<
  IssueObservation,
  'onProject' | 'projectDetails' | 'projectStatus' | 'projectPriority' | 'projectSize'
> {
  const projectItem = items.find(
    (item) => item.project.number === 7 && item.project.owner.login === 'rafaeltab'
  );
  if (!projectItem)
    return {
      onProject: false,
      projectDetails:
        items.length === 0
          ? { projectId: null, status: null, priority: null, size: null }
          : undefined,
      projectStatus: null,
      projectPriority: null,
      projectSize: null,
    };
  const { project, fieldValueByName, priority, size } = projectItem;
  return {
    onProject: true,
    projectDetails: project.id
      ? {
          projectId: project.id,
          status: selectedChoice(fieldValueByName),
          priority: selectedChoice(priority, ['P0', 'P1', 'P2', 'P3', 'P4']),
          size: selectedChoice(size, ['XS', 'S', 'M', 'L', 'XL']),
        }
      : undefined,
    projectStatus: fieldValueByName?.name ?? null,
    projectPriority: priority?.name ?? null,
    projectSize: size?.name ?? null,
  };
}

function translateIssue(
  issue: IssueMetadata,
  candidate: boolean,
  blockers: readonly number[],
  parents: readonly number[],
  pullRequests: readonly number[],
  nativeBlockers: readonly number[]
): IssueObservation {
  const { onProject, projectDetails, projectStatus, projectPriority, projectSize } = projectFacts(
    issue.projectItems.nodes
  );
  return {
    author: issue.author.login,
    updatedAt: issue.updatedAt,
    labelDetails: issue.labels.nodes.every((l) => l.id && l.color)
      ? issue.labels.nodes.map((l) => label.parse(l))
      : undefined,
    assigneeDetails: issue.assignees.nodes.every((a) => a.id && a.url)
      ? issue.assignees.nodes.map((a) => user.parse(a))
      : undefined,
    projectDetails,
    nativeParent: issue.parent?.number ?? null,
    nativeBlockers: nativeBlockers,
    onProject,
    number: issue.number,
    url: issue.url,
    title: issue.title,
    body: issue.body,
    open: issue.state === 'OPEN',
    candidate,
    labels: issue.labels.nodes.map((l) => l.name),
    assignees: issue.assignees.nodes.map((a) => a.login),
    projectStatus,
    projectPriority,
    projectSize,
    commentCount: issue.comments.totalCount,
    blockers,
    parents,
    pullRequests: pullRequests,
  };
}
const pullMetadataFields = '__typename number url title isDraft updatedAt';
const closingIssuesFields =
  'closingIssuesReferences(first:100) { nodes { number url } pageInfo { hasNextPage } }';
const pullRuntimeFields = `number url labels(first:100) { nodes { ${labelFields} } pageInfo { hasNextPage } } mergeable reviewRequests(first:100) { nodes { requestedReviewer { __typename ... on User { ${userFields} } ... on Team { id } } } pageInfo { hasNextPage } } state headRefOid headRefName baseRefOid baseRefName mergedAt mergeCommit { oid } reviewDecision reviews(first:100) { nodes { state submittedAt author { login avatarUrl url ... on User { id name } ... on Bot { id } } commit { oid } } pageInfo { hasNextPage } } commits(last:1) { nodes { commit { oid statusCheckRollup { state contexts(first:100) { nodes { __typename ... on CheckRun { id name status conclusion detailsUrl startedAt completedAt } ... on StatusContext { id context state targetUrl } } pageInfo { hasNextPage } } } } } }`;

type IssueWithAssociations = z.infer<typeof schema>['data']['repository']['issue'];

function observedIssue(
  issue: IssueWithAssociations,
  n: number,
  candidate: boolean,
  native: readonly { number: number; html_url: string }[]
) {
  if (issue.number !== n || issue.url !== `https://github.com/rafaeltab/wallpaperdb/issues/${n}`)
    throw new GitHubAdapterError({ message: 'Mismatched observation' });
  if (
    issue.parent &&
    issue.parent.url !== `https://github.com/rafaeltab/wallpaperdb/issues/${issue.parent.number}`
  )
    throw new GitHubAdapterError({ message: 'Unsupported foreign parent' });
  if (
    native.some((i) => i.html_url !== `https://github.com/rafaeltab/wallpaperdb/issues/${i.number}`)
  )
    throw new GitHubAdapterError({ message: 'Unsupported foreign blocker' });
  const blockers = blockerNumbers(native, issue.body);
  const parents = [
    ...new Set([
      ...(issue.parent ? [issue.parent.number] : []),
      ...[
        ...issue.body.matchAll(
          /(?:^#{1,6} +Parent[^\n]*\n(?:\s*\n)*|^Parent:\s*)(?:https:\/\/github.com\/rafaeltab\/wallpaperdb\/issues\/|#)(\d+)/gim
        ),
      ].map((m) => Number(m[1])),
    ]),
  ];
  const prs = associatedPulls(issue, n);
  const metadata = translateIssue(
    issue,
    candidate,
    blockers,
    parents,
    prs.map((p) => p.number),
    native.map((b) => b.number)
  );
  return { metadata, pullRequests: prs };
}

function associatedPulls(issue: IssueWithAssociations, n: number): AssociatedPull[] {
  const linked = new Map<number, AssociatedPull>();
  for (const pr of issue.closedByPullRequestsReferences.nodes) {
    if (pr.url !== `https://github.com/rafaeltab/wallpaperdb/pull/${pr.number}`)
      throw new GitHubAdapterError({ message: 'Unsupported foreign linked PR' });
    linked.set(pr.number, { ...pr, linkedIssues: [n], crossReferencedIssues: [] });
  }
  for (const { source: pr } of issue.timelineItems.nodes) {
    if (
      pr.__typename !== 'PullRequest' ||
      pr.url !== `https://github.com/rafaeltab/wallpaperdb/pull/${pr.number}`
    )
      continue;
    const previous = linked.get(pr.number);
    linked.set(pr.number, {
      ...(previous ?? { ...pr, linkedIssues: [], crossReferencedIssues: [] }),
      crossReferencedIssues: [n],
    });
  }
  return [...linked.values()];
}

function seedIssueNumbers(
  indexed: readonly number[],
  retained: readonly number[],
  readIssues: boolean
): number[] {
  if (indexed.length > 1000)
    throw new GitHubAdapterError({ message: 'Issue index exceeds supported bound' });
  return readIssues ? [...new Set([...indexed, ...retained])] : [];
}

function takeIssueBatch(pending: number[], seen: Set<number>): number[] {
  const batch = [...new Set(pending.splice(0, 20))].filter((n) => !seen.has(n));
  for (const n of batch) seen.add(n);
  if (seen.size > 1000)
    throw new GitHubAdapterError({ message: 'Context exceeds supported bound' });
  return batch;
}

function knownPullAssociationStates(
  related: readonly AssociatedPull[],
  pulls: ReadonlyMap<number, PullObservation>
): Map<number, PullAssociationState> {
  const states = new Map<number, PullAssociationState>();
  for (const pr of related) {
    const observed = pulls.get(pr.number);
    if (observed)
      states.set(pr.number, {
        __typename: 'PullRequest',
        number: observed.number,
        url: observed.url,
        state: observed.state,
      });
  }
  return states;
}

function verifyPullAssociationStates(
  expected: readonly AssociatedPull[],
  states: Map<number, PullAssociationState>,
  fresh: ReadonlyMap<number, unknown>
): void {
  for (const [n, item] of fresh) {
    const related = associationPull.parse(item);
    if (
      related.number !== n ||
      related.url !== `https://github.com/rafaeltab/wallpaperdb/pull/${n}`
    )
      throw new GitHubAdapterError({ message: 'Invalid related PR identity' });
    states.set(n, related);
  }
  for (const pr of expected)
    if (states.get(pr.number)?.state !== pr.state)
      throw new GitHubAdapterError({ message: 'Inconsistent related PR observation' });
}

type Merge = { mergedAt: string; commit: string };
type MergedLayer = { pr: PullObservation; merge: Merge };

function mergeOf(parsed: ParsedPull): Merge | undefined {
  return parsed.state === 'MERGED' && parsed.mergedAt && parsed.mergeCommit
    ? { mergedAt: parsed.mergedAt, commit: parsed.mergeCommit.oid }
    : undefined;
}

/**
 * Merged pull requests that close a prerequisite without landing on the default branch
 * themselves. Only these need stack delivery evidence.
 */
function stackMergedProofs(
  issues: readonly IssueObservation[],
  pulls: Iterable<PullObservation>,
  merges: ReadonlyMap<number, Merge>
): MergedLayer[] {
  const prerequisites = new Set(issues.flatMap((issue) => issue.blockers));
  return [...pulls].flatMap((pr) => {
    const merge = merges.get(pr.number);
    return merge && !pr.landing && pr.linkedIssues.some((linked) => prerequisites.has(linked))
      ? [{ pr, merge }]
      : [];
  });
}

/** Record delivery for each layer its stack has landed. A failed read fails only that pull. */
async function publishStackLandings(
  layers: readonly MergedLayer[],
  landed: (layer: MergedLayer) => Promise<boolean>,
  publish: (pull: PullObservation) => void,
  failed: (key: string, cause: unknown) => void
) {
  for (const layer of layers) {
    try {
      if (await landed(layer)) publish({ ...layer.pr, landing: { commit: layer.merge.commit } });
    } catch (cause) {
      failed(`pull:${layer.pr.number}`, cause);
    }
  }
}

/**
 * A stack merge delivers a layer whose own target is another layer. Delivery never
 * reverts, so remember it; an absent record can still appear shortly after the merge.
 */
function stackLandingReader(gh: GitHubRead, now: () => number) {
  const read = new Map<number, { landed: boolean; readAt: number }>();
  return async ({ pr, merge }: MergedLayer, branch: string | undefined, signal: AbortSignal) => {
    if (!branch) return false;
    const known = read.get(pr.number);
    const at = now();
    if (known && (known.landed || at - known.readAt < negativeLandingRetentionMs))
      return known.landed;
    const landed = await readStackLanding(
      gh,
      { number: pr.number, branch, head: pr.head, mergedAt: merge.mergedAt },
      signal
    );
    read.set(pr.number, { landed, readAt: at });
    return landed;
  };
}

/** Decorate one complete collection from its own facts. It must not read GitHub. */
type EvaluateFacts = (facts: Facts) => Effect.Effect<Facts, Unavailable>;
const negativeLandingRetentionMs = 15 * 60_000;
export function githubObservations(
  project: string,
  admitted: () => Effect.Effect<readonly number[], Unavailable>,
  evaluate?: EvaluateFacts,
  read?: GitHubRead,
  synchronization: ProjectSynchronizationOptions & {
    readIssues?: boolean;
    readPullRequests?: boolean;
  } = {}
): ObservationSource {
  const gh =
    read ??
    ((args: string[], signal?: AbortSignal) =>
      command('gh', args, project, signal).then(JSON.parse));
  const collections = Semaphore.makeUnsafe(1);
  const readIssues = synchronization.readIssues !== false;
  const readPullRequests = synchronization.readPullRequests !== false;
  const unobserved = !readPullRequests ? 'pullRequests' : !readIssues ? 'issues' : undefined;
  const synchronizationCache = projectSynchronization({
    ...synchronization,
    content:
      unobserved === 'pullRequests'
        ? 'issues'
        : unobserved === 'issues'
          ? 'pull-requests'
          : undefined,
  });
  const emptyConnection = { nodes: [], pageInfo: { hasNextPage: false } };
  const readStackLandingOnce = stackLandingReader(gh, synchronization.now ?? Date.now);
  const issueFieldsWithContext = `number url ${issuePresentationFields} blockedBy(first:100) { nodes { number url } pageInfo { hasNextPage } } ${readPullRequests ? issuePullFields : ''}`;
  return {
    read: (publish) =>
      Effect.gen(function* () {
        const retained = yield* admitted();
        const queue = yield* Queue.make<
          (CollectedObservation & { diagnosticCause?: unknown }) | null
        >();
        let incomplete = false;
        const failed = (key: string, diagnosticCause: unknown) => {
          incomplete = true;
          Queue.offerUnsafe(queue, {
            kind: 'failure',
            key,
            error: 'github-observations',
            diagnosticCause,
          });
        };
        const consumer = yield* Effect.forkChild(
          Effect.all(
            Array.from({ length: 4 }, () =>
              Effect.gen(function* () {
                for (;;) {
                  const item = yield* Queue.take(queue);
                  if (item === null) return;
                  if (item.kind === 'failure') yield* Effect.logError(item.diagnosticCause);
                  const complete: CollectedObservation =
                    item.kind === 'failure'
                      ? { kind: 'failure', key: item.key, error: item.error }
                      : item;
                  if (publish)
                    yield* publish(
                      complete.kind === 'issue' && !readPullRequests
                        ? { ...complete, pullRequestsUnobserved: true }
                        : complete
                    );
                }
              })
            ),
            { concurrency: 4 }
          )
        );
        const collected: { facts: Facts; commit(): void } = yield* Effect.tryPromise({
          try: async (signal) => {
            const lifetime = new AbortController();
            signal = AbortSignal.any([signal, lifetime.signal]);
            let initialPulls: Promise<void> | undefined;
            try {
              const snapshot = await synchronizationCache.begin(gh, signal);
              const openProjectNumbers = (kind: 'Issue' | 'PullRequest'): number[] =>
                snapshot.members
                  .filter((item) => item.__typename === kind && item.state === 'OPEN')
                  .map((item) => item.number);
              const pendingIssues = seedIssueNumbers(
                openProjectNumbers('Issue'),
                retained,
                readIssues
              );
              const rawIssues = new Map<number, unknown>();
              const refreshRelationships = async (numbers: readonly number[]) => {
                const relations = await snapshot.hydrate(
                  'Issue',
                  numbers,
                  issueFieldsWithContext,
                  true
                );
                for (const [n, value] of relations)
                  rawIssues.set(n, {
                    ...z.record(z.unknown()).parse(rawIssues.get(n)),
                    ...z.record(z.unknown()).parse(value),
                  });
              };
              const decodeIssue = (n: number) => {
                const raw = readPullRequests
                  ? rawIssues.get(n)
                  : {
                      ...z.record(z.unknown()).parse(rawIssues.get(n)),
                      closedByPullRequestsReferences: emptyConnection,
                      timelineItems: emptyConnection,
                    };
                const parsed = schema.parse({ data: { repository: { issue: raw } } }).data
                  .repository.issue;
                const native = z.object({ blockedBy: connection(ref) }).parse(raw).blockedBy.nodes;
                return observedIssue(
                  parsed,
                  n,
                  parsed.state === 'OPEN' &&
                    parsed.labels.nodes.some((l) => l.name === 'ready-for-agent'),
                  native.map((b) => ({ number: b.number, html_url: b.url }))
                );
              };
              const seen = new Set<number>();
              const issues: IssueObservation[] = [];
              const pulls = new Map<number, PullObservation>();
              const associations = new Map<
                number,
                Pick<PullObservation, 'linkedIssues' | 'crossReferencedIssues'>
              >();
              const publishPull = (value: PullObservation) => {
                const related = associations.get(value.number);
                const complete = {
                  ...value,
                  linkedIssues: [
                    ...new Set([...value.linkedIssues, ...(related?.linkedIssues ?? [])]),
                  ],
                  crossReferencedIssues: [
                    ...new Set([
                      ...value.crossReferencedIssues,
                      ...(related?.crossReferencedIssues ?? []),
                    ]),
                  ],
                };
                pulls.set(value.number, complete);
                Queue.offerUnsafe(queue, { kind: 'pull', value: complete });
              };
              const publishIssue = ({
                metadata,
                pullRequests,
              }: ReturnType<typeof observedIssue>) => {
                for (const pr of pullRequests) {
                  const previous = associations.get(pr.number);
                  associations.set(pr.number, {
                    linkedIssues: [
                      ...new Set([...(previous?.linkedIssues ?? []), ...pr.linkedIssues]),
                    ],
                    crossReferencedIssues: [
                      ...new Set([
                        ...(previous?.crossReferencedIssues ?? []),
                        ...pr.crossReferencedIssues,
                      ]),
                    ],
                  });
                  const complete = pulls.get(pr.number);
                  if (complete) publishPull(complete);
                }
                const existing = issues.findIndex((i) => i.number === metadata.number);
                if (existing >= 0) issues.splice(existing, 1);
                issues.push(metadata);
                Queue.offerUnsafe(queue, { kind: 'issue', value: metadata });
                pendingIssues.push(...metadata.blockers, ...metadata.parents);
              };
              // Reviews, mergeability, heads and checks are independently mutable. Refresh
              // every relevant PR in bounded batches, regardless of project timestamps.
              const merges = new Map<number, Merge>();
              const requestedPulls = new Map<number, Promise<void>>();
              const hydratePulls = async (numbers: readonly number[]): Promise<void> => {
                if (pulls.size + numbers.length > 1000)
                  throw new GitHubAdapterError({ message: 'Pull context exceeds supported bound' });
                const payload = await (async () => {
                  const metadata = await snapshot.hydrate(
                    'PullRequest',
                    numbers,
                    pullMetadataFields
                  );
                  const values = await snapshot.hydrate(
                    'PullRequest',
                    numbers,
                    readIssues ? `${pullRuntimeFields} ${closingIssuesFields}` : pullRuntimeFields,
                    true
                  );
                  return { metadata, values };
                })().catch((cause) => {
                  for (const n of numbers) failed(`pull:${n}`, cause);
                  return undefined;
                });
                if (!payload) return;
                const { metadata, values } = payload;
                // The hydration batch is bounded to 20 PRs. Complete each item
                // independently; all requests still use the shared GitHub budget.
                await Promise.all(
                  [...values].map(async ([n, raw]) => {
                    try {
                      const parsed = pull.parse({
                        ...z.record(z.unknown()).parse(metadata.get(n)),
                        ...z.record(z.unknown()).parse(raw),
                        ...(!readIssues ? { closingIssuesReferences: emptyConnection } : {}),
                      });
                      if (
                        parsed.number !== n ||
                        parsed.url !== `https://github.com/rafaeltab/wallpaperdb/pull/${n}`
                      )
                        throw new GitHubAdapterError({ message: 'Invalid related PR identity' });
                      const [complete] = await checkRequirements(
                        gh,
                        [translatePull(parsed, snapshot.defaultBranch?.name)],
                        signal
                      );
                      if (!complete)
                        throw new GitHubAdapterError({ message: 'Missing complete pull' });
                      const merge = mergeOf(parsed);
                      if (merge) merges.set(n, merge);
                      publishPull(complete);
                    } catch (cause) {
                      failed(`pull:${n}`, cause);
                    }
                  })
                );
              };
              const collectPulls = async (numbers: readonly number[]): Promise<void> => {
                const fresh = [...new Set(numbers)].filter((n) => !requestedPulls.has(n));
                let chain = Promise.resolve();
                for (let offset = 0; offset < fresh.length; offset += 20) {
                  const batch = fresh.slice(offset, offset + 20);
                  chain = chain.then(() => hydratePulls(batch));
                  for (const n of batch) requestedPulls.set(n, chain);
                  void chain.catch(() => undefined);
                }
                await Promise.all([
                  ...new Set(numbers.flatMap((n) => requestedPulls.get(n) ?? [])),
                ]);
              };
              let pullsFinished = false;
              initialPulls = collectPulls(readPullRequests ? openProjectNumbers('PullRequest') : [])
                .then(() => {
                  for (const pr of pulls.values()) {
                    if (readIssues && pr.state === 'OPEN') pendingIssues.push(...pr.linkedIssues);
                  }
                })
                .finally(() => {
                  pullsFinished = true;
                });
              // Observe rejection immediately while independent issue requests finish.
              void initialPulls.catch(() => undefined);
              while (pendingIssues.length || !pullsFinished) {
                if (!pendingIssues.length) {
                  await initialPulls;
                  continue;
                }
                const batch = takeIssueBatch(pendingIssues, seen);
                const missing = batch.filter((n) => !rawIssues.has(n));
                try {
                  for (const [n, raw] of await snapshot.hydrate('Issue', missing, issueFields))
                    rawIssues.set(n, raw);
                  await refreshRelationships(batch);
                } catch (cause) {
                  for (const n of batch) failed(`issue:${n}`, cause);
                  continue;
                }
                const values = batch.flatMap((n) => {
                  try {
                    return [decodeIssue(n)];
                  } catch (cause) {
                    failed(`issue:${n}`, cause);
                    return [];
                  }
                });
                const completeValues: typeof values = [];
                for (const value of values) {
                  const states = knownPullAssociationStates(value.pullRequests, pulls);
                  const missing = value.pullRequests
                    .filter((pr) => !states.has(pr.number))
                    .map((pr) => pr.number);
                  try {
                    const raw = await snapshot
                      .hydrate('PullRequest', missing, associationFields, true)
                      .catch((cause) => {
                        for (const n of missing) failed(`pull:${n}`, cause);
                        throw cause;
                      });
                    verifyPullAssociationStates(value.pullRequests, states, raw);
                  } catch (cause) {
                    failed(`issue:${value.metadata.number}`, cause);
                    continue;
                  }
                  completeValues.push(value);
                  publishIssue(value);
                }
                await collectPulls(
                  [
                    ...new Set(
                      completeValues.flatMap((value) => value.pullRequests.map((pr) => pr.number))
                    ),
                  ].filter((n) => !pulls.has(n))
                );
              }
              await initialPulls;
              await publishStackLandings(
                stackMergedProofs(issues, pulls.values(), merges),
                (layer) => readStackLandingOnce(layer, snapshot.defaultBranch?.name, signal),
                publishPull,
                failed
              );
              const facts: Facts = {
                unobserved,
                defaultBranch: snapshot.defaultBranch,
                issues: issues.sort((a, b) => a.number - b.number),
                pullRequests: [...pulls.values()],
                verifiedPrBases: await verifiedBases(gh, [...pulls.values()], signal),
              };
              return { facts, commit: snapshot.commit };
            } finally {
              lifetime.abort();
              await initialPulls?.catch(() => undefined);
            }
          },
          catch: (cause) => new Unavailable({ operation: 'github-observations', cause }),
        }).pipe(
          Effect.ensuring(
            Queue.offerAll(queue, [null, null, null, null]).pipe(
              Effect.andThen(Fiber.join(consumer)),
              Effect.catch(Effect.logError)
            )
          ),
          Effect.tapError(Effect.logError),
          Effect.withSpan('factory.github.observations')
        );
        yield* Fiber.join(consumer);
        if (incomplete)
          return yield* Effect.fail(
            new Unavailable({ operation: 'github-observations', cause: null })
          );
        if (evaluate) {
          const evaluated = yield* evaluate(collected.facts).pipe(Effect.tapError(Effect.logError));
          if (publish)
            for (const value of evaluated.issues)
              if (value.evaluation)
                yield* publish(
                  readPullRequests
                    ? { kind: 'issue', value }
                    : { kind: 'issue', value, pullRequestsUnobserved: true }
                );
          collected.facts = evaluated;
        }
        yield* Effect.try({
          try: collected.commit,
          catch: (cause) => new Unavailable({ operation: 'github-observations', cause }),
        }).pipe(Effect.tapError(Effect.logError));
        return collected.facts;
      }).pipe(collections.withPermits(1)),
  };
}

type ParsedPull = z.infer<typeof pull>;
type PullReviewer = NonNullable<PullObservation['reviewers']>[number];

const rollupStates: ReadonlyMap<string, PullObservation['ci']> = new Map([
  ['SUCCESS', 'SUCCESS'],
  ['FAILURE', 'FAILURE'],
  ['ERROR', 'FAILURE'],
  ['PENDING', 'PENDING'],
  ['EXPECTED', 'PENDING'],
]);

function pullCheckFacts(pr: ParsedPull): Pick<PullObservation, 'ci' | 'checkRuns'> {
  const commit = pr.commits.nodes[0]?.commit;
  const rollup = commit?.oid === pr.headRefOid ? commit.statusCheckRollup : undefined;
  return {
    ci: rollupStates.get(rollup?.state ?? '') ?? 'UNKNOWN',
    checkRuns: rollup?.contexts?.nodes.map((check) => ({
      id: check.id,
      name: check.name ?? check.context ?? 'Unknown check',
      state: checkState(check.conclusion ?? check.state ?? check.status),
      url: check.detailsUrl ?? check.targetUrl ?? null,
      head: pr.headRefOid,
      startedAt: check.startedAt ?? null,
      completedAt: check.completedAt ?? null,
    })),
  };
}

function pullReviewerFacts(
  pr: ParsedPull
): Pick<PullObservation, 'reviewersComplete' | 'reviewers'> {
  const requests = pr.reviewRequests?.nodes;
  if (!requests) return { reviewersComplete: undefined, reviewers: undefined };
  const reviews = pr.reviews.nodes;
  const submitted = reviews.flatMap((review): PullReviewer[] =>
    review.author
      ? [
          {
            user: review.author,
            state: reviewState(review.state),
            submittedAt: review.submittedAt ?? null,
            head: review.commit?.oid ?? null,
          },
        ]
      : []
  );
  const requested = requests.flatMap((request): PullReviewer[] => {
    const parsed = user.safeParse(request.requestedReviewer);
    return parsed.success
      ? [{ user: parsed.data, state: 'requested', submittedAt: null, head: null }]
      : [];
  });
  return {
    reviewersComplete: submitted.length === reviews.length && requested.length === requests.length,
    reviewers: [...submitted, ...requested],
  };
}

function translatePull(pr: ParsedPull, defaultBranch?: string): PullObservation {
  const { ci, checkRuns } = pullCheckFacts(pr);
  const { reviewersComplete, reviewers } = pullReviewerFacts(pr);
  return {
    title: pr.title,
    draft: pr.isDraft,
    updatedAt: pr.updatedAt,
    mergeability: pr.mergeable,
    labelDetails: pr.labels?.nodes,
    checkRuns,
    reviewersComplete,
    reviewers,
    number: pr.number,
    url: pr.url,
    state: pr.state,
    head: pr.headRefOid,
    headBranch: pr.headRefName,
    base: pr.baseRefOid,
    baseBranch: pr.baseRefName,
    crossReferencedIssues: [],
    linkedIssues: pr.closingIssuesReferences.nodes
      .filter((i) => i.url === `https://github.com/rafaeltab/wallpaperdb/issues/${i.number}`)
      .map((i) => i.number),
    review:
      pr.reviewDecision === 'APPROVED' &&
      !pr.reviews.nodes.some((r) => r.state === 'APPROVED' && r.commit?.oid === pr.headRefOid)
        ? 'UNKNOWN'
        : (pr.reviewDecision ?? 'UNKNOWN'),
    ci,
    evidenceHead: pr.headRefOid,
    ...(pr.state === 'MERGED' && pr.mergeCommit && pr.baseRefName === defaultBranch
      ? { landing: { commit: pr.mergeCommit.oid } }
      : {}),
  };
}

function selectedChoice(value: z.infer<typeof choice> | null, order: string[] = []) {
  if (!value?.optionId) return null;
  const rank = order.indexOf(value.name);
  return { id: value.optionId, name: value.name, rank: rank < 0 ? null : rank };
}
type CheckRunState = NonNullable<PullObservation['checkRuns']>[number]['state'];

const checkStates: ReadonlyMap<string, CheckRunState> = new Map([
  ['SUCCESS', 'passed'],
  ['FAILURE', 'failed'],
  ['ERROR', 'failed'],
  ['TIMED_OUT', 'failed'],
  ['CANCELLED', 'failed'],
  ['ACTION_REQUIRED', 'failed'],
  ['STARTUP_FAILURE', 'failed'],
  ['IN_PROGRESS', 'running'],
  ['PENDING', 'running'],
  ['QUEUED', 'queued'],
  ['WAITING', 'queued'],
  ['REQUESTED', 'queued'],
  ['EXPECTED', 'queued'],
  ['SKIPPED', 'skipped'],
  ['NEUTRAL', 'neutral'],
]);

function checkState(value: string | null | undefined): CheckRunState {
  return checkStates.get(value ?? '') ?? 'unknown';
}
function reviewState(value: string): NonNullable<PullObservation['reviewers']>[number]['state'] {
  switch (value) {
    case 'APPROVED':
      return 'approved';
    case 'CHANGES_REQUESTED':
      return 'changes-requested';
    case 'DISMISSED':
      return 'dismissed';
    default:
      return 'commented';
  }
}

async function verifiedBases(
  read: GitHubRead,
  pulls: readonly PullObservation[],
  signal: AbortSignal
) {
  const edges: { base: number; tip: number }[] = [];
  for (const tip of pulls.filter((p) => p.state === 'OPEN')) {
    const matches = pulls.filter(
      (p) =>
        p.state === 'OPEN' &&
        p.number !== tip.number &&
        p.headBranch === tip.baseBranch &&
        p.head === tip.base
    );
    if (matches.length !== 1) continue;
    const base = matches[0];
    const comparison = z
      .object({ status: z.string(), merge_base_commit: z.object({ sha: z.string() }) })
      .parse(
        await read(
          ['api', `repos/rafaeltab/wallpaperdb/compare/${base.head}...${tip.head}`],
          signal
        )
      );
    if (
      ['ahead', 'identical'].includes(comparison.status) &&
      comparison.merge_base_commit.sha === base.head
    )
      edges.push({ base: base.number, tip: tip.number });
  }
  return edges;
}

async function checkRequirements(
  read: GitHubRead,
  pulls: readonly PullObservation[],
  signal: AbortSignal
): Promise<readonly PullObservation[]> {
  const entries = pulls.flatMap((pr) =>
    (pr.checkRuns ?? []).map((check) => ({ pr: pr.number, check }))
  );
  const requirements = new Map<string, boolean>();
  for (let offset = 0; offset < entries.length; offset += 100) {
    const batch = entries.slice(offset, offset + 100);
    const fields = batch
      .map(
        (entry, index) =>
          `c${index}:node(id:${JSON.stringify(entry.check.id)}) { ... on CheckRun { isRequired(pullRequestNumber:${entry.pr}) } ... on StatusContext { isRequired(pullRequestNumber:${entry.pr}) } }`
      )
      .join(' ');
    const result = z
      .object({ data: z.record(z.object({ isRequired: z.boolean() }).nullable()) })
      .parse(await read(['api', 'graphql', '-f', `query=query { ${fields} }`], signal));
    for (const [index, entry] of batch.entries()) {
      const value = result.data[`c${index}`];
      if (value) requirements.set(`${entry.pr}/${entry.check.id}`, value.isRequired);
    }
  }
  return pulls.map((pr) => ({
    ...pr,
    checkRuns: pr.checkRuns?.map((check) => ({
      ...check,
      requirement: requirements.has(`${pr.number}/${check.id}`)
        ? requirements.get(`${pr.number}/${check.id}`)
          ? ('required' as const)
          : ('optional' as const)
        : ('unknown' as const),
    })),
  }));
}
