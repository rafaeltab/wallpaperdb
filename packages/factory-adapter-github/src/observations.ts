import { Effect, Fiber, Queue, Semaphore } from 'effect';
import { Unavailable } from '@wallpaperdb/factory-capabilities/job';
import { GitHubAdapterError } from './errors.js';
import type {
  CollectedObservation,
  Facts,
  IssueObservation,
  ObservationSource,
  PullObservation,
} from '@wallpaperdb/factory-capabilities/observe';
import type { Actor, Issue, SelectedPullRequest, User } from '@wallpaperdb/github-sdk';
import {
  answered,
  type Contents,
  contentBatchSize,
  contentOf,
  issueContents,
  pullRequestContents,
} from './content-reads.js';
import { blockerNumbers } from './implementation.js';
import { type ProjectSynchronizationOptions, projectSynchronization } from './project-sync.js';
import type { SdkSend } from './sdk-requests.js';
import { readStackLanding } from './stacks.js';
import { headCheckFacts } from './check-rollup.js';

type GitHubRead = (args: string[], signal?: AbortSignal) => Promise<unknown>;

type PullAssociationState = Pick<SelectedPullRequest, 'number' | 'state' | 'url'>;
type AssociatedPull = PullAssociationState & {
  linkedIssues: readonly number[];
  crossReferencedIssues: readonly number[];
};
const associationFields = ['number', 'state', 'url'] as const;

const issueContextFields = [
  'assignees',
  'author',
  'blockedBy',
  'comments',
  'labels',
  'number',
  'parent',
  'projectItems',
  'url',
] as const;
const issuePullRequestFields = ['closedByPullRequestsReferences', 'timelineItems'] as const;
/** What a token that cannot read pull requests leaves unread of an issue. */
const withoutPullRequests = { closedByPullRequestsReferences: [], timelineItems: [] };
const projectFields = ['Priority', 'Size', 'Status'] as const;
type ObservedIssue = Pick<
  Issue,
  | (typeof issueContextFields)[number]
  | (typeof issuePullRequestFields)[number]
  | 'body'
  | 'state'
  | 'title'
  | 'updatedAt'
>;

const pullRequestRuntimeFields = [
  'baseRefName',
  'baseRefOid',
  'headRefName',
  'headRefOid',
  'labels',
  'mergeCommit',
  'mergeable',
  'mergedAt',
  'number',
  'reviewDecision',
  'reviewRequests',
  'reviews',
  'state',
  'statusCheckRollup',
  'url',
] as const;
/** What a token that cannot read issues leaves unread of a pull request. */
const withoutIssues = { closingIssuesReferences: [] };
type ObservedPull = Pick<
  SelectedPullRequest,
  | (typeof pullRequestRuntimeFields)[number]
  | 'closingIssuesReferences'
  | 'isDraft'
  | 'title'
  | 'updatedAt'
>;

const labelFacts = ({ id, name, color }: Issue['labels'][number]) => ({ id, name, color });

const userFacts = ({ id, login, name, avatarUrl, url }: Pick<User, 'name'> & Actor) => ({
  id,
  login,
  name,
  avatarUrl,
  url,
});

type ProjectFieldName = (typeof projectFields)[number];

/** The option a Project item has chosen. A field that offers no options cannot be planned with. */
function chosenOption(item: Issue['projectItems'][number], field: ProjectFieldName) {
  const value = item.fieldValues[field];
  if (!value) return null;
  if (!('optionId' in value) || value.optionId === null || value.name === null)
    throw new GitHubAdapterError({ message: `Project field ${field} is not a single selection` });
  return { optionId: value.optionId, name: value.name };
}

function projectFacts(
  items: Issue['projectItems']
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
  const status = chosenOption(projectItem, 'Status');
  const priority = chosenOption(projectItem, 'Priority');
  const size = chosenOption(projectItem, 'Size');
  return {
    onProject: true,
    projectDetails: {
      projectId: projectItem.project.id,
      status: selectedChoice(status),
      priority: selectedChoice(priority, ['P0', 'P1', 'P2', 'P3', 'P4']),
      size: selectedChoice(size, ['XS', 'S', 'M', 'L', 'XL']),
    },
    projectStatus: status?.name ?? null,
    projectPriority: priority?.name ?? null,
    projectSize: size?.name ?? null,
  };
}

function translateIssue(
  issue: ObservedIssue,
  candidate: boolean,
  blockers: readonly number[],
  parents: readonly number[],
  pullRequests: readonly number[],
  nativeBlockers: readonly number[]
): IssueObservation {
  const { onProject, projectDetails, projectStatus, projectPriority, projectSize } = projectFacts(
    issue.projectItems
  );
  if (!issue.author) throw new GitHubAdapterError({ message: 'Issue author is unavailable' });
  return {
    author: issue.author.login,
    updatedAt: issue.updatedAt,
    labelDetails: issue.labels.map(labelFacts),
    assigneeDetails: issue.assignees.map(userFacts),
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
    labels: issue.labels.map((l) => l.name),
    assignees: issue.assignees.map((a) => a.login),
    projectStatus,
    projectPriority,
    projectSize,
    commentCount: issue.comments.totalCount,
    blockers,
    parents,
    pullRequests: pullRequests,
  };
}
function observedIssue(issue: ObservedIssue, n: number) {
  const candidate =
    issue.state === 'OPEN' && issue.labels.some((l) => l.name === 'ready-for-agent');
  const native = issue.blockedBy;
  if (issue.number !== n || issue.url !== `https://github.com/rafaeltab/wallpaperdb/issues/${n}`)
    throw new GitHubAdapterError({ message: 'Mismatched observation' });
  if (
    issue.parent &&
    issue.parent.url !== `https://github.com/rafaeltab/wallpaperdb/issues/${issue.parent.number}`
  )
    throw new GitHubAdapterError({ message: 'Unsupported foreign parent' });
  if (native.some((i) => i.url !== `https://github.com/rafaeltab/wallpaperdb/issues/${i.number}`))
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

const association = ({ number, state, url }: PullAssociationState): PullAssociationState => ({
  number,
  state,
  url,
});

function associatedPulls(issue: ObservedIssue, n: number): AssociatedPull[] {
  const linked = new Map<number, AssociatedPull>();
  for (const pr of issue.closedByPullRequestsReferences) {
    if (pr.url !== `https://github.com/rafaeltab/wallpaperdb/pull/${pr.number}`)
      throw new GitHubAdapterError({ message: 'Unsupported foreign linked PR' });
    linked.set(pr.number, { ...association(pr), linkedIssues: [n], crossReferencedIssues: [] });
  }
  for (const { source: pr } of issue.timelineItems) {
    if (
      pr.__typename !== 'PullRequest' ||
      pr.url !== `https://github.com/rafaeltab/wallpaperdb/pull/${pr.number}`
    )
      continue;
    const previous = linked.get(pr.number);
    linked.set(pr.number, {
      ...(previous ?? { ...association(pr), linkedIssues: [], crossReferencedIssues: [] }),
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
  const batch = [...new Set(pending.splice(0, contentBatchSize))].filter((n) => !seen.has(n));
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
  fresh: ReadonlyMap<number, PullAssociationState | Error>
): void {
  for (const [n, related] of fresh) {
    if (related instanceof Error) throw related;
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

const readable = (numbers: readonly number[], details: Contents<unknown>) =>
  numbers.filter((n) => !(details.get(n) instanceof Error));

type Merge = { mergedAt: string; commit: string };
type MergedLayer = { pr: PullObservation; merge: Merge };

function mergeOf(parsed: ObservedPull): Merge | undefined {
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
/** How an observation reads GitHub. Stack landings are still read through `gh`. */
export interface ObservationReads {
  readonly read: GitHubRead;
  readonly send: SdkSend;
}

export function githubObservations(
  { read: gh, send }: ObservationReads,
  admitted: () => Effect.Effect<readonly number[], Unavailable>,
  evaluate?: EvaluateFacts,
  synchronization: ProjectSynchronizationOptions & {
    readIssues?: boolean;
    readPullRequests?: boolean;
  } = {}
): ObservationSource {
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
  const readStackLandingOnce = stackLandingReader(gh, synchronization.now ?? Date.now);
  const issueFields = readPullRequests
    ? [...issueContextFields, ...issuePullRequestFields]
    : issueContextFields;
  const pullRequestFields = readIssues
    ? ([...pullRequestRuntimeFields, 'closingIssuesReferences'] as const)
    : pullRequestRuntimeFields;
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
              const snapshot = await synchronizationCache.begin(send, signal);
              const openProjectNumbers = (kind: 'Issue' | 'PullRequest'): number[] =>
                snapshot.members
                  .filter((item) => item.__typename === kind && item.state === 'OPEN')
                  .map((item) => item.number);
              const pendingIssues = seedIssueNumbers(
                openProjectNumbers('Issue'),
                retained,
                readIssues
              );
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
                const details = await snapshot.pullRequestDetails(numbers);
                const runtime = await pullRequestContents(
                  send,
                  readable(numbers, details),
                  pullRequestFields,
                  signal
                );
                // The hydration batch is bounded to 20 PRs. Complete each item
                // independently; all requests still use the shared GitHub budget.
                await Promise.all(
                  numbers.map(async (n) => {
                    try {
                      const observed: ObservedPull = {
                        ...withoutIssues,
                        ...contentOf(details, n),
                        ...contentOf(runtime, n),
                      };
                      if (
                        observed.number !== n ||
                        observed.url !== `https://github.com/rafaeltab/wallpaperdb/pull/${n}`
                      )
                        throw new GitHubAdapterError({ message: 'Invalid related PR identity' });
                      const complete = await checkRequirements(
                        send,
                        translatePull(observed, snapshot.defaultBranch.name),
                        signal
                      );
                      const merge = mergeOf(observed);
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
                const details = await snapshot.issueDetails(batch);
                const context = await issueContents(
                  send,
                  readable(batch, details),
                  { fields: issueFields, projectFields },
                  signal
                );
                const values = batch.flatMap((n) => {
                  try {
                    const observed: ObservedIssue = {
                      ...contentOf(details, n),
                      ...withoutPullRequests,
                      ...contentOf(context, n),
                    };
                    return [observedIssue(observed, n)];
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
                    const related = await pullRequestContents(
                      send,
                      missing,
                      associationFields,
                      signal
                    );
                    for (const [n, pr] of related) if (pr instanceof Error) failed(`pull:${n}`, pr);
                    verifyPullAssociationStates(value.pullRequests, states, related);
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
                (layer) => readStackLandingOnce(layer, snapshot.defaultBranch.name, signal),
                publishPull,
                failed
              );
              const facts: Facts = {
                unobserved,
                defaultBranch: snapshot.defaultBranch,
                issues: issues.sort((a, b) => a.number - b.number),
                pullRequests: [...pulls.values()],
                verifiedPrBases: await verifiedBases(send, [...pulls.values()], signal),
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

type PullReviewer = NonNullable<PullObservation['reviewers']>[number];

function pullReviewerFacts(
  pr: ObservedPull
): Pick<PullObservation, 'reviewersComplete' | 'reviewers'> {
  const { reviewRequests: requests, reviews } = pr;
  const submitted = reviews.flatMap((review): PullReviewer[] =>
    review.author
      ? [
          {
            user: userFacts(review.author),
            state: reviewState(review.state),
            submittedAt: review.submittedAt,
            head: review.commit?.oid ?? null,
          },
        ]
      : []
  );
  const requested = requests.flatMap((request): PullReviewer[] => {
    const reviewer = request.requestedReviewer;
    return reviewer && 'login' in reviewer
      ? [{ user: userFacts(reviewer), state: 'requested', submittedAt: null, head: null }]
      : [];
  });
  return {
    reviewersComplete: submitted.length === reviews.length && requested.length === requests.length,
    reviewers: [...submitted, ...requested],
  };
}

function translatePull(pr: ObservedPull, defaultBranch?: string): PullObservation {
  const { ci, checkRuns } = headCheckFacts(pr.headRefOid, pr.statusCheckRollup);
  const { reviewersComplete, reviewers } = pullReviewerFacts(pr);
  return {
    title: pr.title,
    draft: pr.isDraft,
    updatedAt: pr.updatedAt,
    mergeability: pr.mergeable,
    labelDetails: pr.labels.map(labelFacts),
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
    linkedIssues: pr.closingIssuesReferences
      .filter((i) => i.url === `https://github.com/rafaeltab/wallpaperdb/issues/${i.number}`)
      .map((i) => i.number),
    review:
      pr.reviewDecision === 'APPROVED' &&
      !pr.reviews.some((r) => r.state === 'APPROVED' && r.commit?.oid === pr.headRefOid)
        ? 'UNKNOWN'
        : (pr.reviewDecision ?? 'UNKNOWN'),
    ci,
    evidenceHead: pr.headRefOid,
    ...(pr.state === 'MERGED' && pr.mergeCommit && pr.baseRefName === defaultBranch
      ? { landing: { commit: pr.mergeCommit.oid } }
      : {}),
  };
}

function selectedChoice(value: ReturnType<typeof chosenOption>, order: string[] = []) {
  if (!value) return null;
  const rank = order.indexOf(value.name);
  return { id: value.optionId, name: value.name, rank: rank < 0 ? null : rank };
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
  send: SdkSend,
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
    const comparison = answered(
      await send('readCommitRelation', (read, options) => read(base.head, tip.head, options), {
        signal,
      })
    );
    if (
      ['ahead', 'identical'].includes(comparison.status) &&
      comparison.merge_base_commit.sha === base.head
    )
      edges.push({ base: base.number, tip: tip.number });
  }
  return edges;
}

const requirementBatchSize = 100;

async function checkRequirements(
  send: SdkSend,
  pull: PullObservation,
  signal: AbortSignal
): Promise<PullObservation> {
  const checks = pull.checkRuns ?? [];
  const required = new Map<string, boolean | null>();
  for (let offset = 0; offset < checks.length; offset += requirementBatchSize) {
    const references = checks
      .slice(offset, offset + requirementBatchSize)
      .map(({ id }) => ({ id, pullRequest: pull.number }));
    const read = await send(
      'readCheckRequirements',
      (readRequirements, options) => readRequirements(references, options),
      { signal }
    );
    for (const { id, isRequired } of answered(read)) required.set(id, isRequired);
  }
  const requirement = (id: string) => {
    const isRequired = required.get(id) ?? null;
    if (isRequired === null) return 'unknown' as const;
    return isRequired ? ('required' as const) : ('optional' as const);
  };
  return {
    ...pull,
    checkRuns: pull.checkRuns?.map((check) => ({ ...check, requirement: requirement(check.id) })),
  };
}
