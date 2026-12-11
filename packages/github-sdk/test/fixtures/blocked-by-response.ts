import type { RestIssue } from '../../src/index.js';

const api = 'https://api.github.com';

export const hubotRest = {
  avatar_url: 'https://avatars.githubusercontent.com/u/480938?v=4',
  events_url: `${api}/users/hubot/events{/privacy}`,
  followers_url: `${api}/users/hubot/followers`,
  following_url: `${api}/users/hubot/following{/other_user}`,
  gists_url: `${api}/users/hubot/gists{/gist_id}`,
  gravatar_id: '',
  html_url: 'https://github.com/hubot',
  id: 480938,
  login: 'hubot',
  node_id: 'MDQ6VXNlcjQ4MDkzOA==',
  organizations_url: `${api}/users/hubot/orgs`,
  received_events_url: `${api}/users/hubot/received_events`,
  repos_url: `${api}/users/hubot/repos`,
  site_admin: false,
  starred_url: `${api}/users/hubot/starred{/owner}{/repo}`,
  subscriptions_url: `${api}/users/hubot/subscriptions`,
  type: 'User',
  url: `${api}/users/hubot`,
  user_view_type: 'public',
};

/** What the SDK reports for `blockedByAnswer(blockingIssue(number))`. */
export function blockingIssue(number: number): RestIssue {
  const url = `${api}/repos/octo-org/demo/issues/${number}`;
  return {
    active_lock_reason: null,
    assignees: [hubotRest],
    author_association: 'MEMBER',
    body: 'Build it first.',
    closed_at: '2026-01-02T00:00:00Z',
    comments: 2,
    comments_url: `${url}/comments`,
    created_at: '2026-01-01T00:00:00Z',
    events_url: `${url}/events`,
    html_url: `https://github.com/octo-org/demo/issues/${number}`,
    id: 6944067000 + number,
    labels: [
      {
        archived_at: null,
        color: 'd73a4a',
        default: true,
        description: "Something isn't working",
        id: 13431602945,
        name: 'bug',
        node_id: 'LA_kwDOA1',
        url: `${api}/repos/octo-org/demo/labels/bug`,
      },
    ],
    labels_url: `${url}/labels{/name}`,
    locked: false,
    node_id: `I_kwDO${number}`,
    number,
    repository_url: `${api}/repos/octo-org/demo`,
    state: 'closed',
    state_reason: 'completed',
    timeline_url: `${url}/timeline`,
    title: 'Build the SDK',
    updated_at: '2026-01-02T00:00:00Z',
    url,
    user: hubotRest,
  };
}

/** The issue as GitHub answers it, with the fields the SDK does not report. */
export function blockedByAnswer(issue: RestIssue) {
  return {
    ...issue,
    assignee: issue.assignees[0] ?? null,
    milestone: null,
    type: null,
    status: { id: 2, name: 'Backlog', category: 'backlog' },
    issue_field_values: [],
    sub_issues_summary: { total: 0, completed: 0, percent_completed: 0 },
    issue_dependencies_summary: {
      blocked_by: 0,
      total_blocked_by: 0,
      blocking: 1,
      total_blocking: 1,
    },
    repository: { id: 1492350441, name: 'demo', full_name: 'octo-org/demo', private: true },
    reactions: { url: `${issue.url}/reactions`, total_count: 0 },
    performed_via_github_app: null,
    pinned_comment: null,
  };
}

export const coreHeaders = {
  'x-oauth-scopes': 'repo, project',
  'x-ratelimit-limit': '5000',
  'x-ratelimit-remaining': '4990',
  'x-ratelimit-reset': '1767229200',
  'x-ratelimit-resource': 'core',
  'x-ratelimit-used': '10',
};

export const coreFacts = {
  quota: {
    resource: 'core',
    limit: 5000,
    remaining: 4990,
    used: 10,
    resetAt: '2026-01-01T01:00:00.000Z',
    retryAfterSeconds: null,
    graphqlCost: null,
  },
  scopes: ['repo', 'project'],
};
