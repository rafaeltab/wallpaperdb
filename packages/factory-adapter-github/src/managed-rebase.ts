import { Effect } from 'effect';
import { z } from 'zod';
import type { BranchLookup, SelectedPullRequest } from '@wallpaperdb/github-sdk';
import { Unavailable } from '@wallpaperdb/factory-capabilities/job';
import { GitHubAdapterError } from './errors.js';
import {
  validBranchName,
  type PublishedRebase,
  type PullComparison,
  type RebaseHosting,
  type TargetHistory,
} from '@wallpaperdb/factory-capabilities/rebase';
import { settledPromise } from './settled-promise.js';
import { ciFailed, headChecks, rebaseChecks } from './checks.js';
import {
  type Contents,
  contentOf,
  pullRequestContent,
  readSelection,
  selectedContents,
} from './content-reads.js';
import type { githubRequests } from './requests.js';
import { requireTaken, type SdkSend } from './sdk-requests.js';

const branchName = z.string().refine(validBranchName);
const comparedFields = [
  'baseRefName',
  'headRefName',
  'headRefOid',
  'isCrossRepository',
  'state',
] as const;
const rebaseFields = [
  ...comparedFields,
  'author',
  'baseRefOid',
  'statusCheckRollup',
  'url',
] as const;
const historyFields = [
  'baseRefName',
  'baseRefOid',
  'headRefOid',
  'latestBaseRefEvents',
  'state',
] as const;
type ComparedPull = Pick<SelectedPullRequest, (typeof comparedFields)[number]>;

function comparisonSelection(pr: number, target: string, destinationPr?: number) {
  const numbers = destinationPr === undefined ? [pr] : [pr, destinationPr];
  return { pullRequests: { numbers, fields: comparedFields }, branches: [target] };
}

interface ComparisonContents {
  readonly branches: readonly BranchLookup[];
  readonly pullRequests: Contents<ComparedPull>;
}

function observedDestinationHead(
  refHead: string | undefined,
  destination: ComparedPull,
  target: string
) {
  return destination.state === 'OPEN' &&
    !destination.isCrossRepository &&
    branchName.parse(destination.headRefName) === target &&
    destination.headRefOid === refHead
    ? refHead
    : undefined;
}

function observedComparison(
  { branches, pullRequests }: ComparisonContents,
  pr: number,
  target: string,
  destinationPr?: number
) {
  const topic = contentOf(pullRequests, pr);
  const refHead = branches[0]?.oid ?? undefined;
  return {
    topic: {
      open: topic.state === 'OPEN',
      sameRepository: !topic.isCrossRepository,
      branch: branchName.parse(topic.headRefName),
      head: topic.headRefOid,
      target: branchName.parse(topic.baseRefName),
    },
    destinationHead:
      destinationPr === undefined
        ? refHead
        : observedDestinationHead(refHead, contentOf(pullRequests, destinationPr), target),
  };
}

type HistoryPull = Pick<SelectedPullRequest, (typeof historyFields)[number]>;
type TargetChangeEvent = NonNullable<HistoryPull['latestBaseRefEvents']['events'][number]>;
type TargetHistoryEvidence =
  | { kind: 'boundary' }
  | { kind: 'incomplete' }
  | { kind: 'unrelated' }
  | { kind: 'previous-head'; oid: string };

function matchesTargetComparison(history: HistoryPull, topic: PullComparison) {
  return (
    history.state === 'OPEN' &&
    history.headRefOid === topic.head &&
    history.baseRefName === topic.target &&
    history.baseRefOid === topic.targetHead
  );
}

function targetDeletionEvidence(baseRefName: string | null, target: string): TargetHistoryEvidence {
  return baseRefName === null || baseRefName === target
    ? { kind: 'incomplete' }
    : { kind: 'unrelated' };
}

function targetForcePushEvidence(
  event: Extract<TargetChangeEvent, { __typename: 'BaseRefForcePushedEvent' }>,
  target: string
): TargetHistoryEvidence {
  if (!event.ref) return { kind: 'incomplete' };
  if (event.ref.prefix !== 'refs/heads/' || event.ref.name !== target) return { kind: 'unrelated' };
  if (!event.beforeCommit) return { kind: 'incomplete' };
  return { kind: 'previous-head', oid: event.beforeCommit.oid };
}

function targetHistoryEvidence(
  event: TargetChangeEvent | null,
  target: string
): TargetHistoryEvidence {
  switch (event?.__typename) {
    case 'BaseRefChangedEvent':
      return { kind: 'boundary' };
    case 'BaseRefDeletedEvent':
      return targetDeletionEvidence(event.baseRefName, target);
    case 'BaseRefForcePushedEvent':
      return targetForcePushEvidence(event, target);
    default:
      return { kind: 'incomplete' };
  }
}

function observeTargetTimeline(
  timeline: HistoryPull['latestBaseRefEvents'],
  target: string
): TargetHistory {
  const previousHeads: string[] = [];
  // Earlier events belong to the previous target assignment.
  for (const event of [...timeline.events].reverse()) {
    const evidence = targetHistoryEvidence(event, target);
    switch (evidence.kind) {
      case 'boundary':
        return { kind: 'observed', previousHeads };
      case 'incomplete':
        return { kind: 'incomplete' };
      case 'previous-head':
        previousHeads.push(evidence.oid);
        break;
      case 'unrelated':
        break;
    }
  }
  return timeline.hasEarlier ? { kind: 'incomplete' } : { kind: 'observed', previousHeads };
}

function observeRebasePull(send: SdkSend, pr: number): ReturnType<RebaseHosting['observe']> {
  return settledPromise({
    try: async (signal) => {
      const pull = await pullRequestContent(send, pr, rebaseFields, signal);
      if (pull.url !== `https://github.com/rafaeltab/wallpaperdb/pull/${pr}`)
        throw new GitHubAdapterError({ message: 'Mismatched managed rebase PR' });
      const checks = headChecks(pull);
      return {
        pr,
        url: pull.url,
        open: pull.state === 'OPEN',
        sameRepository: !pull.isCrossRepository,
        branch: branchName.parse(pull.headRefName),
        head: pull.headRefOid,
        target: branchName.parse(pull.baseRefName),
        targetHead: pull.baseRefOid,
        checks: rebaseChecks(checks),
        author: pull.author?.login,
        failingNames: checks
          .filter(ciFailed)
          .map((check) => ('name' in check ? check.name : check.context)),
      };
    },
    catch: (cause) => new Unavailable({ operation: 'observe-rebase-pull', cause }),
  }).pipe(Effect.withSpan('factory.github.observe-rebase-pull'));
}

export function verifyCiRepairComparison(
  send: SdkSend,
  expected: Pick<PublishedRebase, 'pr' | 'url' | 'branch' | 'head' | 'target'>
) {
  return observeRebasePull(send, expected.pr).pipe(
    Effect.map(
      (current) =>
        current.open &&
        current.sameRepository &&
        current.pr === expected.pr &&
        current.url === expected.url &&
        current.branch === expected.branch &&
        current.head === expected.head &&
        current.target === expected.target
    )
  );
}

export function githubRebaseHosting(
  gh: Pick<ReturnType<typeof githubRequests>, 'guardedMutation' | 'send'>
): RebaseHosting {
  return {
    observe: (pr) => observeRebasePull(gh.send, pr),
    observeComparison: (pr, target, destinationPr) =>
      settledPromise({
        try: async (signal) =>
          observedComparison(
            await readSelection(gh.send, comparisonSelection(pr, target, destinationPr), signal),
            pr,
            target,
            destinationPr
          ),
        catch: (cause) => new Unavailable({ operation: 'observe-rebase-comparison', cause }),
      }).pipe(Effect.withSpan('factory.github.observe-rebase-comparison')),
    targetHistory: (topic) =>
      settledPromise({
        try: async (signal): Promise<TargetHistory> => {
          const history = await pullRequestContent(gh.send, topic.pr, historyFields, signal);
          if (!matchesTargetComparison(history, topic)) return { kind: 'changed' };
          return observeTargetTimeline(history.latestBaseRefEvents, topic.target);
        },
        catch: (cause) => new Unavailable({ operation: 'observe-rebase-target-history', cause }),
      }).pipe(Effect.withSpan('factory.github.observe-rebase-target-history')),
    retarget: ({ pr, branch, head, previousTarget, target, destinationHead, destinationPr }) =>
      settledPromise({
        try: async (signal) => {
          const written = await gh.guardedMutation(
            'changePullRequestBase',
            (change, options) => change(pr, target, options),
            signal,
            {
              operation: 'selectIssuesAndPullRequests',
              call: (select, options) =>
                select(comparisonSelection(pr, target, destinationPr), options),
              accepts: (answer) => {
                const current = observedComparison(
                  selectedContents(answer),
                  pr,
                  target,
                  destinationPr
                );
                return (
                  current.topic.open &&
                  current.topic.sameRepository &&
                  current.topic.branch === branch &&
                  current.topic.head === head &&
                  current.topic.target === previousTarget &&
                  current.destinationHead === destinationHead
                );
              },
            }
          );
          if (!written) return false;
          requireTaken(written);
          return true;
        },
        catch: (cause) => new Unavailable({ operation: 'retarget-rebase-pull', cause }),
      }).pipe(Effect.withSpan('factory.github.retarget-rebase-pull')),
  };
}
