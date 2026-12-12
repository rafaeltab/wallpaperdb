import type { Actor, Issue, Label, RestIssue, RestLabel, RestUser } from '@wallpaperdb/github-sdk';
import type { GitHubSimulation } from './contract.js';

/** The REST root every URL of an issue object leads to, whichever address serves the object. */
export const restRoot = 'https://api.github.com';

export const lockReasons = {
  OFF_TOPIC: 'off-topic',
  RESOLVED: 'resolved',
  SPAM: 'spam',
  TOO_HEATED: 'too heated',
} as const;

const stateReasons = {
  COMPLETED: 'completed',
  DUPLICATE: 'duplicate',
  NOT_PLANNED: 'not_planned',
  REOPENED: 'reopened',
} as const;

const states = { CLOSED: 'closed', OPEN: 'open' } as const;

/** GitHub numbers users and labels. The model names them, so each number follows from the name. */
function numbered(name: string): number {
  let number = 0;
  for (const character of name) {
    number = (number * 31 + (character.codePointAt(0) ?? 0)) % 2_147_483_647;
  }
  return number + 1;
}

export function restUser({ __typename, avatarUrl, id, login, url }: Actor): RestUser {
  const user = `${restRoot}/users/${login}`;
  return {
    avatar_url: avatarUrl,
    events_url: `${user}/events{/privacy}`,
    followers_url: `${user}/followers`,
    following_url: `${user}/following{/other_user}`,
    gists_url: `${user}/gists{/gist_id}`,
    gravatar_id: '',
    html_url: url,
    id: numbered(login),
    login,
    node_id: id,
    organizations_url: `${user}/orgs`,
    received_events_url: `${user}/received_events`,
    repos_url: `${user}/repos`,
    site_admin: false,
    starred_url: `${user}/starred{/owner}{/repo}`,
    subscriptions_url: `${user}/subscriptions`,
    type: __typename,
    url: user,
    user_view_type: 'public',
  };
}

export function restLabel(
  repository: string,
  { color, description, id, isDefault, name }: Label
): RestLabel {
  const label: RestLabel = {
    archived_at: null,
    color,
    default: isDefault,
    description,
    id: numbered(name),
    name,
    node_id: id,
    url: `${repository}/labels/${encodeURIComponent(name)}`,
  };
  return label;
}

function restIssue(repository: string, issue: Issue): RestIssue {
  const url = `${repository}/issues/${issue.number}`;
  return {
    active_lock_reason: issue.activeLockReason && lockReasons[issue.activeLockReason],
    assignees: issue.assignees.map(restUser),
    author_association: issue.authorAssociation,
    // The REST API reports an issue written without a body as having none.
    body: issue.body === '' ? null : issue.body,
    closed_at: issue.closedAt,
    comments: issue.comments.totalCount,
    comments_url: `${url}/comments`,
    created_at: issue.createdAt,
    events_url: `${url}/events`,
    html_url: issue.url,
    id: issue.databaseId ?? 0,
    labels: issue.labels.map((label) => restLabel(repository, label)),
    labels_url: `${url}/labels{/name}`,
    locked: issue.locked,
    node_id: issue.id,
    number: issue.number,
    repository_url: repository,
    state: states[issue.state],
    state_reason: issue.stateReason && stateReasons[issue.stateReason],
    timeline_url: `${url}/timeline`,
    title: issue.title,
    updated_at: issue.updatedAt,
    url,
    user: issue.author && restUser(issue.author),
  };
}

/** Where the REST API serves the simulated repository. */
export function restRepositoryUrl({ target }: GitHubSimulation): string {
  return `${restRoot}/repos/${target.owner}/${target.repository}`;
}

/**
 * The issues that block an issue, as the REST API lists them: in the order the dependencies were
 * added. `null` when the repository has no such issue.
 */
export function restBlockedBy(
  simulation: GitHubSimulation,
  number: number
): readonly RestIssue[] | null {
  const repository = restRepositoryUrl(simulation);
  return (
    simulation
      .issue(number)
      ?.blockedBy.flatMap((blocker) => simulation.issue(blocker.number) ?? [])
      .map((blocker) => restIssue(repository, blocker))
      .reverse() ?? null
  );
}
