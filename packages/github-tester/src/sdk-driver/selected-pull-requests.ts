import type {
  BaseRefEvent,
  PullRequest,
  RequestedReviewer,
  SelectedPullRequest,
  StatusCheckRollup,
  User,
} from '@wallpaperdb/github-sdk';
import { connectionSize } from '../answers/reads.js';

type SelectedBaseRefEvent = NonNullable<
  SelectedPullRequest['latestBaseRefEvents']['events'][number]
>;

export function pickFields<Item extends object, Field extends keyof Item & string>(
  item: Item,
  fields: readonly Field[]
): Pick<Item, Field> {
  const picked = Object.fromEntries(fields.map((field) => [field, item[field]]));
  // biome-ignore lint/plugin/noTypeAssertion: Object.fromEntries returns a string-keyed record rather than the picked field names
  return picked as Pick<Item, Field>;
}

function selectedReviewer(
  reviewer: RequestedReviewer | null
): SelectedPullRequest['reviewRequests'][number]['requestedReviewer'] {
  if (reviewer === null || isUserReviewer(reviewer)) return reviewer;
  return { __typename: reviewer.__typename };
}

function selectedBaseRefEvent(event: BaseRefEvent): SelectedBaseRefEvent {
  switch (event.__typename) {
    case 'BaseRefChangedEvent':
      return { __typename: event.__typename };
    case 'BaseRefDeletedEvent':
      return { __typename: event.__typename, baseRefName: event.baseRefName };
    case 'BaseRefForcePushedEvent':
      return {
        __typename: event.__typename,
        beforeCommit: commitId(event.beforeCommit),
        ref: event.ref && { name: event.ref.name, prefix: event.ref.prefix },
      };
  }
}

const commitId = (commit: { readonly oid: string } | null) => commit && { oid: commit.oid };

function selectedCheck(
  check: StatusCheckRollup['contexts'][number]
): NonNullable<SelectedPullRequest['statusCheckRollup']>['contexts'][number] {
  if (check.__typename === 'CheckRun') {
    const { __typename, completedAt, conclusion, detailsUrl, id, name, startedAt, status } = check;
    return { __typename, completedAt, conclusion, detailsUrl, id, name, startedAt, status };
  }
  const { __typename, context, id, state, targetUrl } = check;
  return { __typename, context, id, state, targetUrl };
}

/** A pull request with the parts the SDK reads less of when it reads chosen fields. */
export function selectedPullRequest(pullRequest: PullRequest): SelectedPullRequest {
  const rollup = pullRequest.statusCheckRollup;
  return {
    ...pullRequest,
    latestBaseRefEvents: {
      events: pullRequest.timelineItems.slice(-connectionSize).map(selectedBaseRefEvent),
      hasEarlier: pullRequest.timelineItems.length > connectionSize,
    },
    reviewRequests: pullRequest.reviewRequests.map(({ requestedReviewer }) => ({
      requestedReviewer: selectedReviewer(requestedReviewer),
    })),
    reviews: pullRequest.reviews.map(({ author, commit, state, submittedAt }) => ({
      author,
      commit: commitId(commit),
      state,
      submittedAt,
    })),
    statusCheckRollup: rollup && {
      commit: commitId(rollup.commit),
      contexts: rollup.contexts.map(selectedCheck),
      state: rollup.state,
    },
  };
}

function isUserReviewer(reviewer: RequestedReviewer): reviewer is User {
  return reviewer.__typename === 'User';
}
