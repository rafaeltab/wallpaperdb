import type { Repository, RestIssue } from '@wallpaperdb/github-sdk';
import { servedComparison } from '../../answers/commit-reads.js';
import { restBlockedBy, restRepositoryUrl, restUser } from '../../answers/rest-issues.js';
import type { GitHubSimulation, OperationName } from '../../contract.js';
import { createActionsApi } from './rest-actions.js';
import { notFoundAt, pageOf } from './rest-pages.js';
import { createPullRequestApi } from './rest-pull-requests.js';
import { createStackApi } from './rest-stacks.js';

export interface RestAnswer {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: unknown;
}

export interface RestRequest {
  readonly operation: OperationName;
  /** What GitHub answers once it has admitted the request. */
  answer(): RestAnswer;
}

export interface RestApi {
  /** `null` for a request the tester does not serve. `url` is the address the request reached. */
  read(method: string, url: URL, body: string): RestRequest | null;
}

/** GitHub addresses a repository by name, and by number in the pages it announces. */
const blockedByPath =
  /^\/(?:repos\/([^/]+)\/([^/]+)|repositories\/(\d+))\/issues\/(\d+)\/dependencies\/blocked_by$/;

/** `null` for text that is not a valid URL encoding. */
function decoded(text: string): string | null {
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
}

const comparePath = /^\/repos\/([^/]+)\/([^/]+)\/compare\/([^/]+)$/;

/** Where the REST API serves each part of a repository, as the repository object names them. */
const repositoryLinks = {
  archive_url: '/{archive_format}{/ref}',
  assignees_url: '/assignees{/user}',
  blobs_url: '/git/blobs{/sha}',
  branches_url: '/branches{/branch}',
  collaborators_url: '/collaborators{/collaborator}',
  comments_url: '/comments{/number}',
  commits_url: '/commits{/sha}',
  compare_url: '/compare/{base}...{head}',
  contents_url: '/contents/{+path}',
  contributors_url: '/contributors',
  deployments_url: '/deployments',
  downloads_url: '/downloads',
  events_url: '/events',
  forks_url: '/forks',
  git_commits_url: '/git/commits{/sha}',
  git_refs_url: '/git/refs{/sha}',
  git_tags_url: '/git/tags{/sha}',
  hooks_url: '/hooks',
  issue_comment_url: '/issues/comments{/number}',
  issue_events_url: '/issues/events{/number}',
  issues_url: '/issues{/number}',
  keys_url: '/keys{/key_id}',
  labels_url: '/labels{/name}',
  languages_url: '/languages',
  merges_url: '/merges',
  milestones_url: '/milestones{/number}',
  notifications_url: '/notifications{?since,all,participating}',
  pulls_url: '/pulls{/number}',
  releases_url: '/releases{/id}',
  stargazers_url: '/stargazers',
  statuses_url: '/statuses/{sha}',
  subscribers_url: '/subscribers',
  subscription_url: '/subscription',
  tags_url: '/tags',
  teams_url: '/teams',
  trees_url: '/git/trees{/sha}',
};

const notFound = notFoundAt(
  'https://docs.github.com/rest/issues/issue-dependencies#list-dependencies-an-issue-is-blocked-by'
);
const commitNotFound = notFoundAt(
  'https://docs.github.com/rest/commits/commits#compare-two-commits'
);

/** Each permission includes the ones before it. */
const permissions = ['READ', 'TRIAGE', 'WRITE', 'MAINTAIN', 'ADMIN'];

/** The planning status GitHub derives for an issue that is closed, assigned or neither. */
function planningStatus({ state, assignees }: RestIssue) {
  if (state === 'closed') return { id: 5, name: 'Done', category: 'completed' };
  return assignees.length > 0
    ? { id: 3, name: 'Todo', category: 'planned' }
    : { id: 2, name: 'Backlog', category: 'backlog' };
}

function repositoryAnswer(simulation: GitHubSimulation, repository: Repository) {
  const url = restRepositoryUrl(simulation);
  const openIssues = simulation.issues().filter(({ state }) => state === 'OPEN').length;
  const granted = permissions.indexOf(repository.viewerPermission ?? '');
  return {
    ...Object.fromEntries(
      Object.entries(repositoryLinks).map(([name, path]) => [name, `${url}${path}`])
    ),
    allow_forking: repository.forkingAllowed,
    archived: repository.isArchived,
    clone_url: `${repository.url}.git`,
    created_at: repository.createdAt,
    default_branch: repository.defaultBranchRef?.name ?? null,
    description: repository.description,
    disabled: repository.isDisabled,
    fork: repository.isFork,
    forks: repository.forkCount,
    forks_count: repository.forkCount,
    full_name: repository.nameWithOwner,
    git_url: `git://github.com/${repository.nameWithOwner}.git`,
    has_discussions: repository.hasDiscussionsEnabled,
    has_downloads: false,
    has_issues: repository.hasIssuesEnabled,
    has_pages: false,
    has_projects: repository.hasProjectsEnabled,
    has_pull_requests: repository.hasPullRequestsEnabled,
    has_wiki: repository.hasWikiEnabled,
    homepage: repository.homepageUrl,
    html_url: repository.url,
    id: repository.databaseId,
    is_template: repository.isTemplate,
    language: null,
    license: null,
    mirror_url: repository.mirrorUrl,
    name: repository.name,
    node_id: repository.id,
    open_issues: openIssues,
    open_issues_count: openIssues,
    owner: restUser(repository.owner),
    permissions: {
      admin: granted >= permissions.indexOf('ADMIN'),
      maintain: granted >= permissions.indexOf('MAINTAIN'),
      push: granted >= permissions.indexOf('WRITE'),
      triage: granted >= permissions.indexOf('TRIAGE'),
      pull: granted >= permissions.indexOf('READ'),
    },
    private: repository.isPrivate,
    pull_request_creation_policy: repository.pullRequestCreationPolicy?.toLowerCase() ?? null,
    pushed_at: repository.pushedAt,
    size: repository.diskUsage,
    ssh_url: repository.sshUrl,
    stargazers_count: repository.stargazerCount,
    svn_url: repository.url,
    topics: [],
    updated_at: repository.updatedAt,
    url,
    visibility: repository.visibility.toLowerCase(),
    watchers: repository.stargazerCount,
    watchers_count: repository.stargazerCount,
    web_commit_signoff_required: repository.webCommitSignoffRequired,
  };
}

export function createRestApi(simulation: GitHubSimulation): RestApi {
  /** GitHub counts a dependency apart while the issue at its other end is open. */
  function dependencies(number: number) {
    const issues = simulation.issues();
    const blockedBy = issues.find((issue) => issue.number === number)?.blockedBy ?? [];
    const blocking = issues.filter((issue) =>
      issue.blockedBy.some((blocker) => blocker.number === number)
    );
    return {
      blocked_by: blockedBy.filter(({ state }) => state === 'OPEN').length,
      total_blocked_by: blockedBy.length,
      blocking: blocking.filter(({ state }) => state === 'OPEN').length,
      total_blocking: blocking.length,
    };
  }

  function subIssues(number: number) {
    const children = simulation.issues().filter(({ parent }) => parent?.number === number);
    const completed = children.filter(({ state }) => state === 'CLOSED').length;
    return {
      total: children.length,
      completed,
      percent_completed:
        children.length === 0 ? 0 : Math.floor((100 * completed) / children.length),
    };
  }

  /** The issue as GitHub answers it, with the fields the SDK does not report. */
  function issueAnswer(issue: RestIssue, repository: Repository) {
    return {
      ...issue,
      assignee: issue.assignees[0] ?? null,
      labels: issue.labels.map((label) => ({ ...label, archived_by: null })),
      status: planningStatus(issue),
      issue_dependencies_summary: dependencies(issue.number),
      issue_field_values: [],
      milestone: null,
      performed_via_github_app: null,
      pinned_comment: null,
      reactions: {
        url: `${issue.url}/reactions`,
        total_count: 0,
        '+1': 0,
        '-1': 0,
        laugh: 0,
        hooray: 0,
        confused: 0,
        heart: 0,
        rocket: 0,
        eyes: 0,
      },
      repository: repositoryAnswer(simulation, repository),
      sub_issues_summary: subIssues(issue.number),
      type: null,
    };
  }

  function blockedBy(number: number, url: URL): RestAnswer {
    const blockers = restBlockedBy(simulation, number);
    if (!blockers) return notFound;
    const repository = simulation.repository();
    const list = `${url.origin}/repositories/${repository.databaseId}/issues/${number}/dependencies/blocked_by`;
    const { slice, link } = pageOf(url, list, blockers.length);
    return {
      headers: link === undefined ? {} : { link },
      body: slice(blockers).map((blocker) => issueAnswer(blocker, repository)),
    };
  }

  function addressed(owner: string, name: string): boolean {
    return `${owner}/${name}`.toLowerCase() === simulation.repository().nameWithOwner.toLowerCase();
  }

  function compared(owner: string, name: string, range: string, commits?: number): RestAnswer {
    const [base, head, ...others] = (decoded(range) ?? '').split('...');
    const comparison =
      addressed(owner, name) && head !== undefined && others.length === 0
        ? simulation.comparison(base, head)
        : null;
    return comparison ? { body: servedComparison(comparison, commits) } : commitNotFound;
  }

  function comparison(method: string, url: URL): RestRequest | null {
    const [, owner, name, range] = comparePath.exec(url.pathname) ?? [];
    if (method !== 'GET' || range === undefined) return null;
    if (url.search === '?per_page=1') {
      return { operation: 'readCommitRelation', answer: () => compared(owner, name, range, 1) };
    }
    return { operation: 'compareCommits', answer: () => compared(owner, name, range) };
  }

  const actions = createActionsApi(simulation, () =>
    repositoryAnswer(simulation, simulation.repository())
  );

  /** GitHub leaves the viewer's permissions out of the repository of a pull request's branches. */
  function branchRepository() {
    const { permissions: _permissions, ...repeated } = repositoryAnswer(
      simulation,
      simulation.repository()
    );
    return repeated;
  }

  const pullRequests = createPullRequestApi(simulation, branchRepository);
  const stacks = createStackApi(simulation);

  return {
    read(method, url, body) {
      const served =
        comparison(method, url) ??
        actions(method, url) ??
        pullRequests(method, url, body) ??
        stacks(method, url, body);
      if (served) return served;
      const [, owner, name, id, number] = blockedByPath.exec(url.pathname) ?? [];
      if (method !== 'GET' || number === undefined) return null;
      return {
        operation: 'readIssueBlockedBy',
        answer() {
          const known =
            id === undefined
              ? addressed(owner, name)
              : Number(id) === simulation.repository().databaseId;
          return known ? blockedBy(Number(number), url) : notFound;
        },
      };
    },
  };
}
