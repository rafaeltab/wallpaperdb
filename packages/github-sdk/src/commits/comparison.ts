import { z } from 'zod';
import { restUser } from '../objects/rest-objects.js';
import { count } from '../objects/scalars.js';
import { reportIncomplete } from '../transport/connections.js';

/** GitHub lists at most this many changed files and does not say when it leaves some out. */
const comparedFilesLimit = 300;

const gitUser = z.object({ name: z.string(), email: z.string(), date: z.string() });

const restCommit = z.object({
  author: restUser.nullable(),
  comments_url: z.string(),
  commit: z.object({
    author: gitUser.nullable(),
    comment_count: count,
    committer: gitUser.nullable(),
    message: z.string(),
    tree: z.object({ sha: z.string(), url: z.string() }),
    url: z.string(),
    verification: z.object({
      payload: z.string().nullable(),
      reason: z.string(),
      signature: z.string().nullable(),
      verified: z.boolean(),
      verified_at: z.string().nullable(),
    }),
  }),
  committer: restUser.nullable(),
  html_url: z.string(),
  node_id: z.string(),
  parents: z.array(z.object({ html_url: z.string(), sha: z.string(), url: z.string() })),
  sha: z.string(),
  url: z.string(),
});

const changedFile = z.object({
  additions: count,
  blob_url: z.string(),
  changes: count,
  contents_url: z.string(),
  deletions: count,
  filename: z.string(),
  /** Absent for a binary file or a diff too large to show. */
  patch: z.string().optional(),
  /** Present for a renamed file. */
  previous_filename: z.string().optional(),
  raw_url: z.string(),
  sha: z.string(),
  status: z.enum(['added', 'removed', 'modified', 'renamed', 'copied', 'changed', 'unchanged']),
});

export const comparisonSchema = z
  .object({
    ahead_by: count,
    base_commit: restCommit,
    behind_by: count,
    commits: z.array(restCommit),
    diff_url: z.string(),
    files: z.array(changedFile),
    html_url: z.string(),
    merge_base_commit: restCommit,
    patch_url: z.string(),
    permalink_url: z.string(),
    status: z.enum(['diverged', 'ahead', 'behind', 'identical']),
    total_commits: count,
    url: z.string(),
  })
  .superRefine(({ commits, total_commits, files }, context) => {
    if (commits.length < total_commits) {
      reportIncomplete(context, 'GitHub holds more commits than it returned', ['commits']);
    }
    if (files.length >= comparedFilesLimit) {
      reportIncomplete(context, 'GitHub may hold more changed files than it returned', ['files']);
    }
  });

/**
 * Field names and values follow the comparison object of GitHub's REST API. `commits` lists the
 * commits of the head that the base does not have, oldest first.
 */
export type CommitComparison = z.infer<typeof comparisonSchema>;
export type RestCommit = z.infer<typeof restCommit>;
export type ChangedFile = z.infer<typeof changedFile>;
