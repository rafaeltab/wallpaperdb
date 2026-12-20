import { z } from 'zod';
import { count } from '../objects/scalars.js';

export const pullRequestMerge = z.object({
  base: z.object({
    ref: z.string(),
    repo: z.object({ default_branch: z.string(), full_name: z.string() }),
  }),
  head: z.object({ sha: z.string() }),
  html_url: z.string(),
  merge_commit_sha: z.string().nullable(),
  merged: z.boolean(),
  merged_at: z.string().nullable(),
  number: count,
});

/**
 * Field names and values follow GitHub's REST pull request object. Until the pull request is
 * merged, `merge_commit_sha` names the commit of GitHub's last test merge.
 */
export type PullRequestMerge = z.infer<typeof pullRequestMerge>;
