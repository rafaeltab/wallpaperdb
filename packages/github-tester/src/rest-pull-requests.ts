import type { PullRequest, RestPullRequest } from '@wallpaperdb/github-sdk';
import { commitNamed } from './branch-state.js';
import type { GitHubSimulation } from './contract.js';
import type { RestRequest } from './rest-api.js';
import { lockReasons, restLabel, restRepositoryUrl, restUser } from './rest-issues.js';
import { notFoundAt, rejectedAt } from './rest-pages.js';

const pullRequestPath = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/;
const documentation = 'https://docs.github.com/rest/pulls/pulls#update-a-pull-request';
const notFound = notFoundAt(documentation);

const mergeability = { CONFLICTING: false, MERGEABLE: true, UNKNOWN: null } as const;

export function restPullRequest(
  simulation: GitHubSimulation,
  pullRequest: PullRequest
): RestPullRequest {
  const { number, baseRefName, headRefName, headRefOid, mergeCommit } = pullRequest;
  const repository = restRepositoryUrl(simulation);
  const url = `${repository}/pulls/${number}`;
  const issue = `${repository}/issues/${number}`;
  const owner = restUser(simulation.repository().owner);
  const mergeable = mergeability[pullRequest.mergeable];
  return {
    active_lock_reason: pullRequest.activeLockReason && lockReasons[pullRequest.activeLockReason],
    additions: pullRequest.additions,
    assignees: [],
    author_association: pullRequest.authorAssociation,
    base: {
      label: `${owner.login}:${baseRefName}`,
      ref: baseRefName,
      sha: pullRequest.baseRefOid,
      user: owner,
    },
    // The REST API reports a pull request written without a body as having none.
    body: pullRequest.body === '' ? null : pullRequest.body,
    changed_files: pullRequest.changedFiles,
    closed_at: pullRequest.closedAt,
    comments: pullRequest.totalCommentsCount ?? 0,
    comments_url: `${issue}/comments`,
    commits: simulation.comparison(baseRefName, headRefOid)?.total_commits ?? 0,
    commits_url: `${url}/commits`,
    created_at: pullRequest.createdAt,
    deletions: pullRequest.deletions,
    diff_url: `${pullRequest.url}.diff`,
    draft: pullRequest.isDraft,
    head: {
      label: `${owner.login}:${headRefName}`,
      ref: headRefName,
      sha: headRefOid,
      user: owner,
    },
    html_url: pullRequest.url,
    id: Number(pullRequest.fullDatabaseId),
    issue_url: issue,
    labels: pullRequest.labels.map((label) => restLabel(repository, label)),
    locked: pullRequest.locked,
    maintainer_can_modify: pullRequest.maintainerCanModify,
    // GitHub keeps the commit of its last test merge until the pull request is merged.
    merge_commit_sha: mergeCommit?.oid ?? commitNamed(`test merge of pull request ${number}`),
    mergeable,
    mergeable_state: pullRequest.mergeStateStatus.toLowerCase(),
    merged: pullRequest.merged,
    merged_at: pullRequest.mergedAt,
    merged_by: pullRequest.mergedBy && restUser(pullRequest.mergedBy),
    node_id: pullRequest.id,
    number,
    patch_url: `${pullRequest.url}.patch`,
    rebaseable: mergeable === null ? null : pullRequest.canBeRebased,
    requested_reviewers: pullRequest.reviewRequests.flatMap(({ requestedReviewer }) =>
      requestedReviewer && 'login' in requestedReviewer ? [restUser(requestedReviewer)] : []
    ),
    review_comment_url: `${repository}/pulls/comments{/number}`,
    review_comments: 0,
    review_comments_url: `${url}/comments`,
    state: pullRequest.state === 'OPEN' ? 'open' : 'closed',
    statuses_url: `${repository}/statuses/${headRefOid}`,
    title: pullRequest.title,
    updated_at: pullRequest.updatedAt,
    url,
    user: pullRequest.author && restUser(pullRequest.author),
  };
}

/** `repository` is the repository object GitHub repeats in the head and the base it answers with. */
export function createPullRequestApi(
  simulation: GitHubSimulation,
  repository: () => unknown
): (method: string, url: URL, body: string) => RestRequest | null {
  /** The pull request as GitHub answers it, with the fields the SDK does not report. */
  function answered(pullRequest: PullRequest) {
    const reported = restPullRequest(simulation, pullRequest);
    const link = (href: string) => ({ href });
    return {
      ...reported,
      labels: reported.labels.map((label) => ({ ...label, archived_by: null })),
      _links: {
        comments: link(reported.comments_url),
        commits: link(reported.commits_url),
        html: link(reported.html_url),
        issue: link(reported.issue_url),
        review_comment: link(reported.review_comment_url),
        review_comments: link(reported.review_comments_url),
        self: link(reported.url),
        statuses: link(reported.statuses_url),
      },
      assignee: null,
      auto_merge: null,
      base: { ...reported.base, repo: repository() },
      head: { ...reported.head, repo: repository() },
      milestone: null,
      requested_teams: [],
    };
  }

  function requestedBase(body: string): string {
    const update: unknown = JSON.parse(body);
    const fields = typeof update === 'object' && update !== null ? Object.entries(update) : [];
    const [[field, base] = []] = fields;
    if (fields.length === 1 && field === 'base' && typeof base === 'string') return base;
    throw simulation.unsupported('an update of a pull request that changes anything but its base');
  }

  return (method, url, body) => {
    const [, owner, name, number] = pullRequestPath.exec(url.pathname) ?? [];
    if (method !== 'PATCH' || number === undefined) return null;
    const base = requestedBase(body);
    return {
      operation: 'changePullRequestBase',
      answer() {
        const { nameWithOwner } = simulation.repository();
        if (`${owner}/${name}`.toLowerCase() !== nameWithOwner.toLowerCase()) return notFound;
        const written = simulation.changePullRequestBase(Number(number), base);
        return 'rejection' in written
          ? rejectedAt(documentation, written.rejection)
          : { body: answered(written.value) };
      },
    };
  };
}
