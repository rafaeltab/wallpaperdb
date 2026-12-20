import type {
  BaseRefEvent,
  CrossReferencedEvent,
  PullRequest,
  PullRequestReference,
  PullRequestReview,
  ReviewRequest,
  StatusCheckRollup,
} from '@wallpaperdb/github-sdk';
import type { NewMerge, NewPullRequest, NewReview, PullRequestChanges } from '../contract.js';
import { type BranchState, commitNamed } from './branch-state.js';
import type { IssueLinks, IssueState } from './issue-state.js';
import { rendered, type SharedObjects, type StoredLabel } from './shared-objects.js';

export interface PullRequestState {
  create(pullRequest: NewPullRequest): number;
  update(number: number, changes: PullRequestChanges): void;
  close(number: number): void;
  merge(number: number, merge: NewMerge): void;
  addReview(number: number, review: NewReview): void;
  requestReview(number: number, reviewer: string): void;
  retarget(number: number, base: string): PullRequest;
  /** Records the force push of a base branch on every open pull request based on it. */
  forcePushBase(branch: string, before: string, after: string): void;
  /**
   * Records the deletion of a base branch on every open pull request based on it, and closes those
   * and the ones opened from it, before the branch goes.
   */
  deleteBase(branch: string): void;
  /** `null` when the repository has no such pull request. Every list is complete, however long. */
  read(number: number): PullRequest | null;
  list(): readonly PullRequest[];
  linksOf: IssueLinks;
}

export interface PullRequestSurroundings {
  readonly shared: SharedObjects;
  readonly branches: BranchState;
  readonly issues: IssueState;
  rollupOf(oid: string): StatusCheckRollup | null;
  /** Issues and pull requests share their numbers. Gives the next one unless one is wanted. */
  takeNumber(wanted?: number): number;
}

type Related =
  | 'baseRefName'
  | 'baseRefOid'
  | 'closingIssues'
  | 'headRefOid'
  | 'labels'
  | 'mentionedIssues'
  | 'reviewDecision';
type Fields = Required<Omit<PullRequestChanges, Related>>;

interface IssueLink {
  readonly issue: number;
  readonly closes: boolean;
  readonly at: string;
}

interface StoredReviewRequest {
  readonly id: number;
  readonly login: string;
}

/** A base-ref event as it was recorded. A force push shows its branch as the branch is now. */
type StoredEvent =
  | Exclude<BaseRefEvent, { __typename: 'BaseRefForcePushedEvent' }>
  | (Omit<Extract<BaseRefEvent, { __typename: 'BaseRefForcePushedEvent' }>, 'ref'> & {
      readonly branch: string;
    });

interface StoredPullRequest {
  fields: Fields;
  readonly number: number;
  readonly author: string;
  readonly createdAt: string;
  updatedAt: string;
  state: PullRequest['state'];
  closedAt: string | null;
  merged: { readonly at: string; readonly by: string; readonly commit: string } | null;
  readonly headRefName: string;
  /** The head commit as of the last change, which a pull request that is not open keeps. */
  headRefOid: string;
  baseRefName: string;
  /** The base commit when the pull request was opened or its base last changed. */
  baseRefOid: string;
  labels: readonly StoredLabel[];
  links: readonly IssueLink[];
  reviews: PullRequestReview[];
  reviewRequests: StoredReviewRequest[];
  events: StoredEvent[];
  /** `undefined` while the decision follows the reviews. */
  decided: PullRequest['reviewDecision'] | undefined;
}

/** How GitHub shows a new pull request to a viewer who administers the repository and opened it. */
const newPullRequestFields: Omit<Fields, 'title'> = {
  activeLockReason: null,
  additions: 0,
  authorAssociation: 'OWNER',
  body: '',
  canBeRebased: false,
  changedFiles: 0,
  createdViaEmail: false,
  deletions: 0,
  includesCreatedEdit: false,
  isArchived: false,
  isCrossRepository: false,
  isDraft: false,
  isInMergeQueue: false,
  isMergeQueueEnabled: false,
  isReadByViewer: true,
  lastEditedAt: null,
  locked: false,
  maintainerCanModify: false,
  mergeStateStatus: 'CLEAN',
  mergeable: 'MERGEABLE',
  totalCommentsCount: 0,
  viewerCanApplySuggestion: true,
  viewerCanAssign: true,
  viewerCanClose: true,
  viewerCanDeleteHeadRef: false,
  viewerCanDisableAgentMerge: false,
  viewerCanDisableAutoMerge: false,
  viewerCanEditFiles: true,
  viewerCanEnableAgentMerge: false,
  viewerCanEnableAutoMerge: false,
  viewerCanLabel: true,
  viewerCanMergeAsAdmin: false,
  viewerCanReact: true,
  viewerCanReopen: false,
  viewerCanSeeAgentMerge: true,
  viewerCanSubscribe: true,
  viewerCanUpdate: true,
  viewerCanUpdateBranch: false,
  viewerCannotUpdateReasons: [],
  viewerDidAuthor: true,
  viewerSubscription: 'SUBSCRIBED',
};

/** The decision GitHub reaches from each reviewer's latest approval or request for changes. */
function decisionOf(reviews: readonly PullRequestReview[]): PullRequest['reviewDecision'] {
  const latest = new Map<string | undefined, PullRequestReview['state']>();
  for (const { author, state } of reviews) {
    if (state === 'APPROVED' || state === 'CHANGES_REQUESTED') latest.set(author?.login, state);
    if (state === 'DISMISSED') latest.delete(author?.login);
  }
  const opinions = [...latest.values()];
  if (opinions.includes('CHANGES_REQUESTED')) return 'CHANGES_REQUESTED';
  return opinions.includes('APPROVED') ? 'APPROVED' : null;
}

export function createPullRequestState(
  owner: string,
  repository: string,
  now: () => string,
  { shared, branches, issues, rollupOf, takeNumber }: PullRequestSurroundings
): PullRequestState {
  const repositoryPath = `/${owner}/${repository}`;
  const pullRequests = new Map<number, StoredPullRequest>();
  let ids = 0;
  const takeId = () => {
    ids += 1;
    return ids;
  };
  const databaseId = (number: number) => 1000 + number;

  function existing(number: number): StoredPullRequest {
    const pullRequest = pullRequests.get(number);
    if (!pullRequest) {
      throw new RangeError(`The simulated repository has no pull request #${number}.`);
    }
    return pullRequest;
  }

  function open(number: number): StoredPullRequest {
    const pullRequest = existing(number);
    if (pullRequest.state === 'OPEN') return pullRequest;
    throw new RangeError(`Pull request #${number} is not open.`);
  }

  function change(number: number, apply: (pullRequest: StoredPullRequest) => void): void {
    const pullRequest = existing(number);
    apply(pullRequest);
    pullRequest.updatedAt = now();
  }

  const isOpen = ({ state }: StoredPullRequest) => state === 'OPEN';
  const openOn = (base: string) =>
    [...pullRequests.values()].filter((other) => isOpen(other) && other.baseRefName === base);

  function headOf(pullRequest: StoredPullRequest): string {
    const tip = isOpen(pullRequest) ? branches.tip(pullRequest.headRefName) : null;
    return tip ?? pullRequest.headRefOid;
  }

  function end(pullRequest: StoredPullRequest, state: 'CLOSED' | 'MERGED'): void {
    pullRequest.headRefOid = headOf(pullRequest);
    pullRequest.state = state;
    pullRequest.closedAt = now();
    pullRequest.updatedAt = now();
  }

  function link(
    pullRequest: StoredPullRequest,
    closing: readonly number[],
    mentioned: readonly number[]
  ): void {
    const wanted = new Map<number, boolean>([
      ...mentioned.map((issue) => [issue, false] as const),
      ...closing.map((issue) => [issue, true] as const),
    ]);
    const known = new Map(pullRequest.links.map((linked) => [linked.issue, linked.at]));
    pullRequest.links = [...wanted].map(([issue, closes]) => {
      issues.reference(issue);
      return { issue, closes, at: known.get(issue) ?? now() };
    });
  }

  function changeBase(pullRequest: StoredPullRequest, base: string): void {
    if (base === pullRequest.baseRefName) return;
    const id = takeId();
    pullRequest.events.push({
      __typename: 'BaseRefChangedEvent',
      actor: shared.actor(owner),
      createdAt: now(),
      currentRefName: base,
      databaseId: id,
      id: `BRCE_${id}`,
      previousRefName: pullRequest.baseRefName,
    });
    pullRequest.baseRefName = base;
    pullRequest.baseRefOid = branches.ensure(base);
  }

  function apply(pullRequest: StoredPullRequest, changes: PullRequestChanges): void {
    const {
      baseRefName,
      baseRefOid,
      closingIssues,
      headRefOid,
      labels,
      mentionedIssues,
      reviewDecision,
      ...fields
    } = structuredClone(changes);
    const linked = (closes: boolean) =>
      pullRequest.links.filter((link) => link.closes === closes).map(({ issue }) => issue);
    pullRequest.fields = { ...pullRequest.fields, ...fields };
    pullRequest.labels = labels?.map(shared.labelNamed) ?? pullRequest.labels;
    if (closingIssues !== undefined || mentionedIssues !== undefined) {
      link(pullRequest, closingIssues ?? linked(true), mentionedIssues ?? linked(false));
    }
    if (headRefOid !== undefined) {
      branches.advance(pullRequest.headRefName, headRefOid);
      pullRequest.headRefOid = headRefOid;
    }
    if (baseRefName !== undefined) changeBase(pullRequest, baseRefName);
    if (baseRefOid !== undefined) pullRequest.baseRefOid = baseRefOid;
    if (reviewDecision !== undefined) pullRequest.decided = reviewDecision;
  }

  function reference({ number, state, fields }: StoredPullRequest): PullRequestReference {
    return {
      __typename: 'PullRequest',
      id: `PR_${number}`,
      number,
      state,
      title: fields.title,
      url: `https://github.com${repositoryPath}/pull/${number}`,
    };
  }

  function reviewRequest({ id, login }: StoredReviewRequest): ReviewRequest {
    return {
      asCodeOwner: false,
      databaseId: id,
      id: `RR_${id}`,
      requestedReviewer: { ...shared.user(login), __typename: 'User' },
    };
  }

  function event(stored: StoredEvent): BaseRefEvent {
    if (stored.__typename !== 'BaseRefForcePushedEvent') return structuredClone(stored);
    const { branch, ...recorded } = stored;
    return { ...structuredClone(recorded), ref: branches.ref(branch) };
  }

  function view(pullRequest: StoredPullRequest): PullRequest {
    const { number, fields, merged } = pullRequest;
    const path = `${repositoryPath}/pull/${number}`;
    const url = `https://github.com${path}`;
    return {
      ...structuredClone(fields),
      author: shared.actor(pullRequest.author),
      baseRef: branches.ref(pullRequest.baseRefName),
      baseRefName: pullRequest.baseRefName,
      baseRefOid: pullRequest.baseRefOid,
      bodyHTML: rendered.body(fields.body),
      bodyText: fields.body,
      checksResourcePath: `${path}/checks`,
      checksUrl: `${url}/checks`,
      closed: !isOpen(pullRequest),
      closedAt: pullRequest.closedAt,
      closingIssuesReferences: pullRequest.links
        .filter(({ closes }) => closes)
        .map(({ issue }) => issues.reference(issue)),
      createdAt: pullRequest.createdAt,
      fullDatabaseId: String(databaseId(number)),
      headRef: branches.ref(pullRequest.headRefName),
      headRefName: pullRequest.headRefName,
      headRefOid: headOf(pullRequest),
      id: `PR_${number}`,
      labels: pullRequest.labels.map(shared.label),
      mergeCommit: merged && branches.commit(merged.commit),
      merged: merged !== null,
      mergedAt: merged?.at ?? null,
      mergedBy: merged && shared.actor(merged.by),
      number,
      permalink: url,
      publishedAt: pullRequest.createdAt,
      resourcePath: path,
      revertResourcePath: `${path}/revert`,
      revertUrl: `${url}/revert`,
      reviewDecision:
        pullRequest.decided === undefined ? decisionOf(pullRequest.reviews) : pullRequest.decided,
      reviewRequests: pullRequest.reviewRequests.map(reviewRequest),
      reviews: structuredClone(pullRequest.reviews),
      state: pullRequest.state,
      statusCheckRollup: rollupOf(headOf(pullRequest)),
      timelineItems: pullRequest.events.map(event),
      titleHTML: rendered.title(fields.title),
      updatedAt: pullRequest.updatedAt,
      url,
      viewerMergeBodyText: fields.title,
      viewerMergeHeadlineText: `Merge pull request #${number} from ${owner}/${pullRequest.headRefName}`,
    };
  }

  function review(
    pullRequest: StoredPullRequest,
    { author = owner, state = 'COMMENTED', body = '' }: NewReview
  ): PullRequestReview {
    const id = takeId();
    const path = `${repositoryPath}/pull/${pullRequest.number}#pullrequestreview-${id}`;
    const submittedAt = state === 'PENDING' ? null : now();
    const own = author === owner;
    return {
      author: shared.user(author),
      authorAssociation: own ? 'OWNER' : 'COLLABORATOR',
      authorCanPushToRepository: true,
      body,
      bodyHTML: rendered.body(body),
      bodyText: body,
      commit: branches.commit(headOf(pullRequest)),
      copilotCodeReviewEffort: null,
      createdAt: now(),
      createdViaEmail: false,
      fullDatabaseId: String(id),
      id: `PRR_${id}`,
      includesCreatedEdit: false,
      isCopilotCodeReview: false,
      isMinimized: false,
      lastEditedAt: null,
      minimizedReason: null,
      publishedAt: submittedAt,
      resourcePath: path,
      state,
      submittedAt,
      updatedAt: now(),
      url: `https://github.com${path}`,
      viewerCanDelete: own,
      viewerCanMinimize: true,
      viewerCanReact: true,
      viewerCanUnminimize: true,
      viewerCanUpdate: own,
      viewerCannotUpdateReasons: [],
      viewerDidAuthor: own,
    };
  }

  function crossReference(
    pullRequest: StoredPullRequest,
    { issue, closes, at }: IssueLink
  ): CrossReferencedEvent {
    const path = `${repositoryPath}/issues/${issue}#ref-pullrequest-${databaseId(pullRequest.number)}`;
    return {
      __typename: 'CrossReferencedEvent',
      actor: shared.actor(pullRequest.author),
      createdAt: at,
      id: `CRE_${pullRequest.number}_${issue}`,
      isCrossRepository: false,
      referencedAt: at,
      resourcePath: path,
      source: reference(pullRequest),
      url: `https://github.com${path}`,
      willCloseTarget: closes && isOpen(pullRequest),
    };
  }

  return {
    create({
      author = owner,
      headRefName,
      baseRefName = branches.defaultBranch(),
      number: wanted,
      ...changes
    }) {
      const number = takeNumber(wanted);
      const pullRequest: StoredPullRequest = {
        fields: { ...newPullRequestFields, title: `Pull request ${number}` },
        number,
        author,
        createdAt: now(),
        updatedAt: now(),
        state: 'OPEN',
        closedAt: null,
        merged: null,
        headRefName,
        headRefOid: branches.ensure(headRefName),
        baseRefName,
        baseRefOid: branches.ensure(baseRefName),
        labels: [],
        links: [],
        reviews: [],
        reviewRequests: [],
        events: [],
        decided: undefined,
      };
      apply(pullRequest, changes);
      pullRequests.set(number, pullRequest);
      return number;
    },
    update: (number, changes) => change(number, (pullRequest) => apply(pullRequest, changes)),
    close: (number) => end(open(number), 'CLOSED'),
    merge(number, { by = owner, commit = commitNamed(`merge of pull request ${number}`) }) {
      const pullRequest = open(number);
      const { baseRefName, headRefName, fields } = pullRequest;
      branches.merge(baseRefName, headOf(pullRequest), {
        oid: commit,
        message: `Merge pull request #${number} from ${owner}/${headRefName}\n\n${fields.title}`,
        author: by,
      });
      end(pullRequest, 'MERGED');
      pullRequest.merged = { at: now(), by, commit };
      if (baseRefName !== branches.defaultBranch()) return;
      for (const { issue, closes } of pullRequest.links) {
        if (closes && issues.reference(issue).state === 'OPEN') {
          issues.update(issue, { state: 'CLOSED' });
        }
      }
    },
    addReview: (number, added) =>
      change(number, (pullRequest) => {
        const submitted = review(pullRequest, added);
        pullRequest.reviews.push(submitted);
        pullRequest.reviewRequests = pullRequest.reviewRequests.filter(
          ({ login }) => login !== submitted.author?.login
        );
      }),
    requestReview: (number, reviewer) =>
      change(number, (pullRequest) => {
        if (pullRequest.reviewRequests.some(({ login }) => login === reviewer)) return;
        pullRequest.reviewRequests.push({ id: takeId(), login: reviewer });
      }),
    retarget(number, base) {
      const pullRequest = existing(number);
      if (base !== pullRequest.baseRefName) {
        changeBase(pullRequest, base);
        pullRequest.updatedAt = now();
      }
      return view(pullRequest);
    },
    forcePushBase(branch, before, after) {
      for (const based of openOn(branch)) {
        based.events.push({
          __typename: 'BaseRefForcePushedEvent',
          actor: shared.actor(owner),
          afterCommit: branches.commit(after),
          beforeCommit: branches.commit(before),
          createdAt: now(),
          id: `BRFPE_${takeId()}`,
          branch,
        });
        based.baseRefOid = after;
        based.updatedAt = now();
      }
    },
    deleteBase(branch) {
      const based = openOn(branch);
      const heading = [...pullRequests.values()].filter(
        (other) => isOpen(other) && other.headRefName === branch
      );
      for (const other of based) {
        other.events.push({
          __typename: 'BaseRefDeletedEvent',
          actor: shared.actor(owner),
          baseRefName: branch,
          createdAt: now(),
          id: `BRDE_${takeId()}`,
        });
      }
      for (const other of new Set([...based, ...heading])) end(other, 'CLOSED');
    },
    read(number) {
      const pullRequest = pullRequests.get(number);
      return pullRequest ? view(pullRequest) : null;
    },
    list: () => [...pullRequests.values()].map(view),
    linksOf(issue) {
      const linking = [...pullRequests.values()].flatMap((pullRequest) =>
        pullRequest.links
          .filter((linked) => linked.issue === issue)
          .map((linked) => ({ pullRequest, linked }))
      );
      return {
        closedByPullRequestsReferences: linking
          .filter(({ linked }) => linked.closes)
          .map(({ pullRequest }) => reference(pullRequest)),
        timelineItems: linking
          .sort((left, right) => left.linked.at.localeCompare(right.linked.at))
          .map(({ pullRequest, linked }) => crossReference(pullRequest, linked)),
      };
    },
  };
}
