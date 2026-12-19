import type { RestIssue, RestUser } from '@wallpaperdb/github-sdk';

const api = 'https://api.github.com';

export function restUser(login: string, id: number): RestUser {
  return {
    avatar_url: `https://avatars.githubusercontent.com/${login}`,
    events_url: `${api}/users/${login}/events{/privacy}`,
    followers_url: `${api}/users/${login}/followers`,
    following_url: `${api}/users/${login}/following{/other_user}`,
    gists_url: `${api}/users/${login}/gists{/gist_id}`,
    gravatar_id: '',
    html_url: `https://github.com/${login}`,
    id,
    login,
    node_id: `U_${login}`,
    organizations_url: `${api}/users/${login}/orgs`,
    received_events_url: `${api}/users/${login}/received_events`,
    repos_url: `${api}/users/${login}/repos`,
    site_admin: false,
    starred_url: `${api}/users/${login}/starred{/owner}{/repo}`,
    subscriptions_url: `${api}/users/${login}/subscriptions`,
    type: 'User',
    url: `${api}/users/${login}`,
    user_view_type: 'public',
  };
}

/**
 * What a consumer reads through the REST API after `createIssue({ title: 'Build the SDK' })` as the
 * first DSL call on a tester started for `octocat/demo`.
 */
export const newRestIssue: RestIssue = {
  active_lock_reason: null,
  assignees: [],
  author_association: 'OWNER',
  body: null,
  closed_at: null,
  comments: 0,
  comments_url: `${api}/repos/octocat/demo/issues/1/comments`,
  created_at: '2026-01-01T00:00:00Z',
  events_url: `${api}/repos/octocat/demo/issues/1/events`,
  html_url: 'https://github.com/octocat/demo/issues/1',
  id: 1001,
  labels: [],
  labels_url: `${api}/repos/octocat/demo/issues/1/labels{/name}`,
  locked: false,
  node_id: 'I_1',
  number: 1,
  repository_url: `${api}/repos/octocat/demo`,
  state: 'open',
  state_reason: null,
  timeline_url: `${api}/repos/octocat/demo/issues/1/timeline`,
  title: 'Build the SDK',
  updated_at: '2026-01-01T00:00:00Z',
  url: `${api}/repos/octocat/demo/issues/1`,
  user: restUser('octocat', 525996631),
};
