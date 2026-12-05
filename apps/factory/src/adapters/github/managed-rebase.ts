import { Effect } from 'effect';
import { z } from 'zod';
import { Unavailable } from '../../capabilities/job/index.js';
import {
  validBranchName,
  type PublishedRebase,
  type RebaseHosting,
  type TargetHistory,
} from '../../capabilities/rebase/index.js';
import { contextualPromise } from './context.js';
import { ciFailed, rebaseChecks, checkRollup } from './checks.js';
import type { githubRequests } from './requests.js';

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
  author: z.object({ login: z.string() }).nullable().optional(),
});
const writeTopic = comparison.omit({
  url: true,
  baseRefOid: true,
  statusCheckRollup: true,
  author: true,
});
const writeComparison = z.object({
  data: z.object({
    repository: z.object({
      topic: writeTopic.nullable(),
      target: z.object({ target: z.object({ oid: head }).nullable() }).nullable(),
      destination: writeTopic.omit({ baseRefName: true }).nullable().optional(),
    }),
  }),
});
const writeQuery = `query FactoryRebaseWrite($topic: Int!, $destination: Int!, $qualified: String!, $withDestination: Boolean!) {
  repository(owner: "rafaeltab", name: "wallpaperdb") {
    topic: pullRequest(number: $topic) {
      number state isCrossRepository headRefName headRefOid baseRefName
    }
    target: ref(qualifiedName: $qualified) { target { oid } }
    destination: pullRequest(number: $destination) @include(if: $withDestination) {
      number state isCrossRepository headRefName headRefOid
    }
  }
}`;

const changeEvents = z.discriminatedUnion('__typename', [
  z.object({ __typename: z.literal('BaseRefChangedEvent') }),
  z.object({ __typename: z.literal('BaseRefDeletedEvent'), baseRefName: z.string().nullable() }),
  z.object({
    __typename: z.literal('BaseRefForcePushedEvent'),
    ref: z.object({ prefix: z.string(), name: z.string() }).nullable(),
    beforeCommit: z.object({ oid: head }).nullable(),
  }),
]);
const targetHistory = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: z
        .object({
          number: z.number().int().positive(),
          state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
          headRefOid: head,
          baseRefName: branch,
          baseRefOid: head,
          timelineItems: z.object({
            pageInfo: z.object({ hasPreviousPage: z.boolean() }),
            nodes: z.array(changeEvents.nullable()).max(100),
          }),
        })
        .nullable(),
    }),
  }),
});
const targetHistoryQuery = `query FactoryOldRebaseTarget($number: Int!) {
  repository(owner: "rafaeltab", name: "wallpaperdb") {
    pullRequest(number: $number) {
      number state headRefOid baseRefName baseRefOid
      timelineItems(last: 100, itemTypes: [BASE_REF_CHANGED_EVENT, BASE_REF_DELETED_EVENT, BASE_REF_FORCE_PUSHED_EVENT]) {
        pageInfo { hasPreviousPage }
        nodes {
          __typename
          ... on BaseRefDeletedEvent { baseRefName }
          ... on BaseRefForcePushedEvent { ref { prefix name } beforeCommit { oid } }
        }
      }
    }
  }
}`;

function comparisonRequest(pr: number, target: string, destinationPr?: number) {
  return [
    'api',
    'graphql',
    '-f',
    `query=${writeQuery}`,
    '-F',
    `topic=${pr}`,
    '-F',
    `destination=${destinationPr ?? pr}`,
    '-f',
    `qualified=refs/heads/${target}`,
    '-F',
    `withDestination=${destinationPr !== undefined}`,
  ];
}

function observedComparison(value: unknown, pr: number, target: string, destinationPr?: number) {
  const { topic, target: ref, destination } = writeComparison.parse(value).data.repository;
  if (!topic || topic.number !== pr) return undefined;
  const refHead = ref?.target?.oid;
  const validDestination =
    destinationPr === undefined ||
    (destination?.number === destinationPr &&
      destination.state === 'OPEN' &&
      !destination.isCrossRepository &&
      destination.headRefName === target &&
      destination.headRefOid === refHead);
  return {
    topic: {
      open: topic.state === 'OPEN',
      sameRepository: !topic.isCrossRepository,
      branch: topic.headRefName,
      head: topic.headRefOid,
      target: topic.baseRefName,
    },
    destinationHead: validDestination ? refHead : undefined,
  };
}

function observeRebasePull(
  gh: (args: string[], signal?: AbortSignal) => Promise<unknown>,
  pr: number
): ReturnType<RebaseHosting['observe']> {
  return contextualPromise({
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
      if (pull.number !== pr || pull.url !== `https://github.com/rafaeltab/wallpaperdb/pull/${pr}`)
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
        author: pull.author?.login,
        failingNames: pull.statusCheckRollup
          .filter(ciFailed)
          .map((check) => ('name' in check ? check.name : check.context)),
      };
    },
    catch: (cause) => new Unavailable({ operation: 'observe-rebase-pull', cause }),
  }).pipe(Effect.withSpan('factory.github.observe-rebase-pull'));
}

export function verifyCiRepairComparison(
  gh: Parameters<typeof observeRebasePull>[0],
  expected: Pick<PublishedRebase, 'pr' | 'url' | 'branch' | 'head' | 'target'>
) {
  return observeRebasePull(gh, expected.pr).pipe(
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

export function githubRebaseHosting(gh: ReturnType<typeof githubRequests>): RebaseHosting {
  return {
    observe: (pr) => observeRebasePull(gh, pr),
    observeComparison: (pr, target, destinationPr) =>
      contextualPromise({
        try: async (signal) =>
          observedComparison(
            await gh(comparisonRequest(pr, target, destinationPr), signal),
            pr,
            target,
            destinationPr
          ),
        catch: (cause) => new Unavailable({ operation: 'observe-rebase-comparison', cause }),
      }).pipe(Effect.withSpan('factory.github.observe-rebase-comparison')),
    targetHistory: (topic) =>
      contextualPromise({
        try: async (signal): Promise<TargetHistory> => {
          const history = targetHistory.parse(
            await gh(
              ['api', 'graphql', '-f', `query=${targetHistoryQuery}`, '-F', `number=${topic.pr}`],
              signal
            )
          ).data.repository.pullRequest;
          if (
            !history ||
            history.number !== topic.pr ||
            history.state !== 'OPEN' ||
            history.headRefOid !== topic.head ||
            history.baseRefName !== topic.target ||
            history.baseRefOid !== topic.targetHead
          )
            return { kind: 'changed' };
          const previousHeads: string[] = [];
          // A target change starts a new comparison. Earlier events belong to its previous target.
          for (const event of [...history.timelineItems.nodes].reverse()) {
            if (!event) return { kind: 'incomplete' };
            if (event.__typename === 'BaseRefChangedEvent')
              return { kind: 'observed', previousHeads };
            if (event.__typename === 'BaseRefDeletedEvent') {
              if (event.baseRefName === null || event.baseRefName === topic.target)
                return { kind: 'incomplete' };
              continue;
            }
            if (!event.ref) return { kind: 'incomplete' };
            if (event.ref.prefix !== 'refs/heads/' || event.ref.name !== topic.target) continue;
            if (!event.beforeCommit) return { kind: 'incomplete' };
            previousHeads.push(event.beforeCommit.oid);
          }
          return history.timelineItems.pageInfo.hasPreviousPage
            ? { kind: 'incomplete' }
            : { kind: 'observed', previousHeads };
        },
        catch: (cause) => new Unavailable({ operation: 'observe-rebase-target-history', cause }),
      }).pipe(Effect.withSpan('factory.github.observe-rebase-target-history')),
    retarget: ({ pr, branch, head, previousTarget, target, destinationHead, destinationPr }) =>
      contextualPromise({
        try: (signal) =>
          gh.guardedMutation(
            [
              'api',
              `repos/rafaeltab/wallpaperdb/pulls/${pr}`,
              '--method',
              'PATCH',
              '-f',
              `base=${target}`,
            ],
            signal,
            {
              read: comparisonRequest(pr, target, destinationPr),
              accepts: (value) => {
                const current = observedComparison(value, pr, target, destinationPr);
                return (
                  current?.topic.open === true &&
                  current.topic.sameRepository &&
                  current.topic.branch === branch &&
                  current.topic.head === head &&
                  current.topic.target === previousTarget &&
                  current.destinationHead === destinationHead
                );
              },
            }
          ),
        catch: (cause) => new Unavailable({ operation: 'retarget-rebase-pull', cause }),
      }).pipe(Effect.withSpan('factory.github.retarget-rebase-pull')),
  };
}
