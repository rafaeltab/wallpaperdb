import type { Actor, Issue, IssueReference, Label, User } from '@wallpaperdb/github-sdk';
import type { IssueChanges, LabelSettings, NewIssue, UserSettings } from './contract.js';

export interface IssueState {
  create(issue: NewIssue): number;
  update(number: number, changes: IssueChanges): void;
  setParent(number: number, parent: number | null): void;
  addBlockedBy(number: number, blocker: number): void;
  removeBlockedBy(number: number, blocker: number): void;
  setLabel(name: string, settings: LabelSettings): void;
  setUser(login: string, settings: UserSettings): void;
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

interface StoredLabel extends Required<LabelSettings> {
  readonly name: string;
  readonly createdAt: string;
  updatedAt: string;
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

/** Pull requests and Project items are not simulated, so no issue is linked to one. */
const unlinked = {
  closedByPullRequestsReferences: [],
  projectItems: [],
  timelineItems: [],
} satisfies Partial<Issue>;

const escapeHtml = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export function createIssueState(owner: string, repository: string, now: () => string): IssueState {
  const repositoryPath = `/${owner}/${repository}`;
  const issues = new Map<number, StoredIssue>();
  const labels = new Map<string, StoredLabel>();
  const users = new Map<string, Required<UserSettings>>();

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

  function labelNamed(name: string): StoredLabel {
    const known = labels.get(name);
    if (known) return known;
    const created = {
      name,
      color: 'ededed',
      description: null,
      isDefault: false,
      createdAt: now(),
      updatedAt: now(),
    };
    labels.set(name, created);
    return created;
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
    issue.labels = named?.map(labelNamed) ?? issue.labels;
    issue.assignees = assignees ?? issue.assignees;
    issue.commentCount = commentCount ?? issue.commentCount;
  }

  function actor(login: string): Actor {
    return {
      __typename: 'User',
      avatarUrl: `https://avatars.githubusercontent.com/${login}`,
      id: `U_${login}`,
      login,
      resourcePath: `/${login}`,
      url: `https://github.com/${login}`,
    };
  }

  const user = (login: string): User => ({ ...actor(login), name: users.get(login)?.name ?? null });

  function label({ name, ...described }: StoredLabel): Label {
    const path = `${repositoryPath}/labels/${encodeURIComponent(name)}`;
    return {
      ...described,
      id: `LA_${name}`,
      name,
      resourcePath: path,
      url: `https://github.com${path}`,
    };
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

  function view(issue: StoredIssue): Issue {
    const { number, fields } = issue;
    const databaseId = 1000 + number;
    const path = `${repositoryPath}/issues/${number}`;
    return {
      ...structuredClone(fields),
      ...unlinked,
      assignees: issue.assignees.map(user),
      author: actor(issue.author),
      // GitHub lists the dependency added last first.
      blockedBy: issue.blockedBy.map(reference).reverse(),
      bodyHTML: fields.body === '' ? '' : `<p dir="auto">${escapeHtml(fields.body)}</p>`,
      bodyResourcePath: `${path}#issue-${databaseId}`,
      bodyText: fields.body,
      bodyUrl: `https://github.com${path}#issue-${databaseId}`,
      closed: fields.state === 'CLOSED',
      closedAt: issue.closedAt,
      comments: { totalCount: issue.commentCount },
      createdAt: issue.createdAt,
      databaseId,
      fullDatabaseId: String(databaseId),
      id: `I_${number}`,
      labels: issue.labels.map(label),
      number,
      parent: issue.parent === null ? null : reference(issue.parent),
      publishedAt: issue.createdAt,
      resourcePath: path,
      titleHTML: escapeHtml(fields.title),
      updatedAt: issue.updatedAt,
      url: `https://github.com${path}`,
    };
  }

  return {
    create({ author = owner, ...changes }) {
      const number = issues.size + 1;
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
    setLabel(name, settings) {
      Object.assign(labelNamed(name), settings, { updatedAt: now() });
    },
    setUser(login, settings) {
      users.set(login, { name: null, ...users.get(login), ...settings });
    },
    read(number) {
      const issue = issues.get(number);
      return issue ? view(issue) : null;
    },
    list: () => [...issues.values()].map(view),
  };
}
