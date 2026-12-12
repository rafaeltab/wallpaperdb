import { z } from 'zod';
import { authorAssociation } from './related-objects.js';
import { restLabel, restLockReason, restUser } from './rest-objects.js';
import { count } from './scalars.js';

const branch = z.object({
  label: z.string(),
  ref: z.string(),
  sha: z.string(),
  user: restUser.nullable(),
});

export const restPullRequest = z.object({
  active_lock_reason: restLockReason.nullable(),
  additions: count,
  assignees: z.array(restUser),
  author_association: authorAssociation,
  base: branch,
  body: z.string().nullable(),
  changed_files: count,
  closed_at: z.string().nullable(),
  comments: count,
  comments_url: z.string(),
  commits: count,
  commits_url: z.string(),
  created_at: z.string(),
  deletions: count,
  diff_url: z.string(),
  draft: z.boolean(),
  head: branch,
  html_url: z.string(),
  id: count,
  issue_url: z.string(),
  labels: z.array(restLabel),
  locked: z.boolean(),
  maintainer_can_modify: z.boolean(),
  merge_commit_sha: z.string().nullable(),
  mergeable: z.boolean().nullable(),
  mergeable_state: z.string(),
  merged: z.boolean(),
  merged_at: z.string().nullable(),
  merged_by: restUser.nullable(),
  node_id: z.string(),
  number: count,
  patch_url: z.string(),
  rebaseable: z.boolean().nullable(),
  requested_reviewers: z.array(restUser),
  review_comment_url: z.string(),
  review_comments: count,
  review_comments_url: z.string(),
  state: z.enum(['open', 'closed']),
  statuses_url: z.string(),
  title: z.string(),
  updated_at: z.string(),
  url: z.string(),
  user: restUser.nullable(),
});

/**
 * Field names and values follow the pull request object of GitHub's REST API: its scalar fields,
 * author, labels, assignees, requested reviewers, the user who merged it, and its head and base
 * without their repositories. `mergeable_state` is GitHub's word, such as `clean` or `unknown`.
 */
export type RestPullRequest = z.infer<typeof restPullRequest>;
