import type { RestPullRequest } from '../../src/index.js';
import { hubotRest } from './blocked-by-response.js';

const api = 'https://api.github.com/repos/octo-org/demo';
const web = 'https://github.com/octo-org/demo';
const head = '29080159438bed8cd1015ef868644b9c9cf2dc47';

/** What the SDK reports for `pullRequestAnswer(retargetedPullRequest)`. */
export const retargetedPullRequest: RestPullRequest = {
  active_lock_reason: null,
  additions: 2,
  assignees: [hubotRest],
  author_association: 'OWNER',
  base: {
    label: 'octo-org:release',
    ref: 'release',
    sha: '0deb0b34ee553c269bd6b114bf66fe8cf1777a72',
    user: hubotRest,
  },
  body: 'Moves the Factory onto the SDK.',
  changed_files: 2,
  closed_at: null,
  comments: 1,
  comments_url: `${api}/issues/14/comments`,
  commits: 3,
  commits_url: `${api}/pulls/14/commits`,
  created_at: '2026-01-01T00:00:00Z',
  deletions: 0,
  diff_url: `${web}/pull/14.diff`,
  draft: false,
  head: { label: 'octo-org:use-the-sdk', ref: 'use-the-sdk', sha: head, user: hubotRest },
  html_url: `${web}/pull/14`,
  id: 5789328280,
  issue_url: `${api}/issues/14`,
  labels: [
    {
      archived_at: null,
      color: 'a2eeef',
      default: true,
      description: 'New feature or request',
      id: 13431619393,
      name: 'enhancement',
      node_id: 'LA_kwDOA2',
      url: `${api}/labels/enhancement`,
    },
  ],
  locked: false,
  maintainer_can_modify: false,
  merge_commit_sha: '495cb5ef151b4add93b092e1a91609ebf897763a',
  mergeable: null,
  mergeable_state: 'unknown',
  merged: false,
  merged_at: null,
  merged_by: null,
  node_id: 'PR_kwDOA14',
  number: 14,
  patch_url: `${web}/pull/14.patch`,
  rebaseable: null,
  requested_reviewers: [hubotRest],
  review_comment_url: `${api}/pulls/comments{/number}`,
  review_comments: 0,
  review_comments_url: `${api}/pulls/14/comments`,
  state: 'open',
  statuses_url: `${api}/statuses/${head}`,
  title: 'Use the SDK',
  updated_at: '2026-01-01T00:00:13Z',
  url: `${api}/pulls/14`,
  user: hubotRest,
};

/** The pull request as GitHub answers it, with the fields the SDK does not report. */
export function pullRequestAnswer(pullRequest: RestPullRequest) {
  const repo = { id: 1492350441, name: 'demo', full_name: 'octo-org/demo', url: api };
  const link = (href: string) => ({ href });
  return {
    ...pullRequest,
    _links: { self: link(pullRequest.url), html: link(pullRequest.html_url) },
    assignee: pullRequest.assignees[0] ?? null,
    auto_merge: null,
    base: { ...pullRequest.base, repo },
    head: { ...pullRequest.head, repo },
    labels: pullRequest.labels.map((label) => ({ ...label, archived_by: null })),
    milestone: null,
    requested_teams: [],
  };
}
