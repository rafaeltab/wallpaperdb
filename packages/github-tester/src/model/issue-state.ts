import type { Issue, IssueReference } from '@wallpaperdb/github-sdk';
import type { IssueChanges, NewIssue } from '../contract.js';
import { rendered, type SharedObjects, type StoredLabel } from './shared-objects.js';

export interface IssueState {
  create(issue: NewIssue): number;
  update(number: number, changes: IssueChanges): void;
  setParent(number: number, parent: number | null): void;
  addBlockedBy(number: number, blocker: number): void;
  removeBlockedBy(number: number, blocker: number): void;
  /** Throws when the repository has no such issue. */
  reference(number: number): IssueReference;
  /** `null` when the repository has no such issue. Every list is complete, however long. */
  read(number: number): Issue | null;
  /** In the order the issues were created. */
  list(): readonly Issue[];
}

type Fields = Required<Omit<IssueChanges, 'labels' | 'assignees' | 'commentCount'>>;

interface StoredIssue {
  fields: Fields;
  readonly number: number;
  readonly author: string;
  readonly createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  labels: readonly StoredLabel[];
  assignees: readonly string[];
  commentCount: number;
  parent: number | null;
  /** In the order the dependencies were added. */
  blockedBy: number[];
}

/** How GitHub shows a new issue to a viewer who administers the repository and wrote the issue. */
const newIssueFields: Omit<Fields, 'title'> = {
  activeLockReason: null,
  authorAssociation: 'OWNER',
  body: '',
  createdViaEmail: false,
  includesCreatedEdit: false,
  isPinned: false,
  isReadByViewer: true,
  lastEditedAt: null,
  locked: false,
  state: 'OPEN',
  stateReason: null,
  trackedIssuesCount: 0,
  viewerCanAssign: true,
  viewerCanClose: true,
  viewerCanDelete: true,
  viewerCanLabel: true,
  viewerCanReact: true,
  viewerCanReopen: true,
  viewerCanSetFields: true,
  viewerCanSetMilestone: true,
  viewerCanSetStatus: true,
  viewerCanSubscribe: true,
  viewerCanType: true,
  viewerCanUpdate: true,
  viewerCanUpdateMetadata: true,
  viewerCannotUpdateReasons: [],
  viewerDidAuthor: true,
  viewerSubscription: 'SUBSCRIBED',
  viewerThreadSubscriptionFormAction: 'UNSUBSCRIBE',
  viewerThreadSubscriptionStatus: 'SUBSCRIBED_TO_THREAD',
};

/** What pull requests add to an issue: the ones that close it and the ones that refer to it. */
export type IssueLinks = (
  number: number
) => Pick<Issue, 'closedByPullRequestsReferences' | 'timelineItems'>;

export interface IssueSurroundings {
  readonly shared: SharedObjects;
  /** Issues and pull requests share their numbers. Gives the next one unless one is wanted. */
  takeNumber(wanted?: number): number;
  readonly links: IssueLinks;
  projectItems(issue: Omit<Issue, 'projectItems'>): Issue['projectItems'];
}

export function createIssueState(
  owner: string,
  repository: string,
  now: () => string,
  { shared, takeNumber, links, projectItems }: IssueSurroundings
): IssueState {
  const repositoryPath = `/${owner}/${repository}`;
  const issues = new Map<number, StoredIssue>();

  function existing(number: number): StoredIssue {
    const issue = issues.get(number);
    if (!issue) throw new RangeError(`The simulated repository has no issue #${number}.`);
    return issue;
  }

  function change(number: number, apply: (issue: StoredIssue) => void): void {
    const issue = existing(number);
    apply(issue);
    issue.updatedAt = now();
  }

  /** Applies the changes and gives a state change the time and reason GitHub would. */
  function apply(issue: StoredIssue, changes: IssueChanges): void {
    const { labels: named, assignees, commentCount, ...fields } = structuredClone(changes);
    const changesState = fields.state !== undefined && fields.state !== issue.fields.state;
    issue.fields = { ...issue.fields, ...fields };
    if (changesState) {
      const closed = issue.fields.state === 'CLOSED';
      issue.closedAt = closed ? now() : null;
      issue.fields.stateReason = fields.stateReason ?? (closed ? 'COMPLETED' : 'REOPENED');
    }
    issue.labels = named?.map(shared.labelNamed) ?? issue.labels;
    issue.assignees = assignees ?? issue.assignees;
    issue.commentCount = commentCount ?? issue.commentCount;
  }

  function reference(number: number): IssueReference {
    const { fields } = existing(number);
    return {
      __typename: 'Issue',
      id: `I_${number}`,
      number,
      state: fields.state,
      title: fields.title,
      url: `https://github.com${repositoryPath}/issues/${number}`,
    };
  }

  function view(stored: StoredIssue): Issue {
    const { number, fields } = stored;
    const databaseId = 1000 + number;
    const path = `${repositoryPath}/issues/${number}`;
    const issue = {
      ...structuredClone(fields),
      ...links(number),
      assignees: stored.assignees.map(shared.user),
      author: shared.actor(stored.author),
      // GitHub lists the dependency added last first.
      blockedBy: stored.blockedBy.map(reference).reverse(),
      bodyHTML: rendered.body(fields.body),
      bodyResourcePath: `${path}#issue-${databaseId}`,
      bodyText: fields.body,
      bodyUrl: `https://github.com${path}#issue-${databaseId}`,
      closed: fields.state === 'CLOSED',
      closedAt: stored.closedAt,
      comments: { totalCount: stored.commentCount },
      createdAt: stored.createdAt,
      databaseId,
      fullDatabaseId: String(databaseId),
      id: `I_${number}`,
      labels: stored.labels.map(shared.label),
      number,
      parent: stored.parent === null ? null : reference(stored.parent),
      publishedAt: stored.createdAt,
      resourcePath: path,
      titleHTML: rendered.title(fields.title),
      updatedAt: stored.updatedAt,
      url: `https://github.com${path}`,
    };
    return { ...issue, projectItems: projectItems(issue) };
  }

  return {
    create({ author = owner, number: wanted, ...changes }) {
      const number = takeNumber(wanted);
      const issue: StoredIssue = {
        fields: { ...newIssueFields, title: `Issue ${number}` },
        number,
        author,
        createdAt: now(),
        updatedAt: now(),
        closedAt: null,
        labels: [],
        assignees: [],
        commentCount: 0,
        parent: null,
        blockedBy: [],
      };
      apply(issue, changes);
      issues.set(number, issue);
      return number;
    },
    update: (number, changes) => change(number, (issue) => apply(issue, changes)),
    setParent(number, parent) {
      if (parent !== null) existing(parent);
      change(number, (issue) => {
        issue.parent = parent;
      });
    },
    addBlockedBy(number, blocker) {
      existing(blocker);
      change(number, (issue) => {
        if (!issue.blockedBy.includes(blocker)) issue.blockedBy.push(blocker);
      });
    },
    removeBlockedBy: (number, blocker) =>
      change(number, (issue) => {
        issue.blockedBy = issue.blockedBy.filter((kept) => kept !== blocker);
      }),
    reference,
    read(number) {
      const issue = issues.get(number);
      return issue ? view(issue) : null;
    },
    list: () => [...issues.values()].map(view),
  };
}
