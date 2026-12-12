import { z } from 'zod';
import { restUser } from './rest-objects.js';
import { count } from './scalars.js';

const stackFields = {
  base: z.object({ ref: z.string() }),
  created_at: z.string(),
  id: count,
  node_id: z.string(),
  number: count,
  open: z.boolean(),
  url: z.string(),
};

const memberFields = {
  draft: z.boolean(),
  merged_at: z.string().nullable(),
  number: count,
  state: z.enum(['open', 'closed']),
};

const stackPullRequest = z.object({
  ...memberFields,
  head: z.object({ ref: z.string(), sha: z.string() }),
});

const branch = z.object({
  ref: z.string(),
  repo: z.object({ id: count, name: z.string(), url: z.string() }),
  sha: z.string(),
});

const stackPullRequestDetails = z.object({
  ...memberFields,
  base: branch,
  head: branch,
  html_url: z.string(),
  id: count,
  node_id: z.string(),
  title: z.string(),
  url: z.string(),
  user: restUser.nullable(),
});

export const stackPage = z
  .array(z.object({ ...stackFields, pull_requests: z.array(stackPullRequest) }))
  .transform((entries) => ({ entries }));

export const stackDetails = z.object({
  ...stackFields,
  pull_requests: z.array(stackPullRequestDetails),
});

/**
 * Field names and values follow the stack object of GitHub's REST API as its list of stacks holds
 * it. `pull_requests` runs from the bottom of the stack to its top, and `base` is the branch the
 * bottom pull request targets.
 */
export type Stack = z.infer<typeof stackPage>['entries'][number];
export type StackPullRequest = z.infer<typeof stackPullRequest>;
/** The stack object as GitHub answers a write with it, which describes each pull request further. */
export type StackDetails = z.infer<typeof stackDetails>;
export type StackPullRequestDetails = z.infer<typeof stackPullRequestDetails>;
