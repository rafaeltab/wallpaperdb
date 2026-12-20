import { z } from 'zod';
import { authorAssociation } from '../objects/related-objects.js';
import { restLabel, restLockReason, restUser } from '../objects/rest-objects.js';
import { count } from '../objects/scalars.js';

const restIssue = z.object({
  active_lock_reason: restLockReason.nullable(),
  assignees: z.array(restUser),
  author_association: authorAssociation,
  body: z.string().nullable(),
  closed_at: z.string().nullable(),
  comments: count,
  comments_url: z.string(),
  created_at: z.string(),
  events_url: z.string(),
  html_url: z.string(),
  id: count,
  labels: z.array(restLabel),
  labels_url: z.string(),
  locked: z.boolean(),
  node_id: z.string(),
  number: count,
  repository_url: z.string(),
  state: z.enum(['open', 'closed']),
  state_reason: z.enum(['completed', 'reopened', 'not_planned', 'duplicate']).nullable(),
  timeline_url: z.string(),
  title: z.string(),
  updated_at: z.string(),
  url: z.string(),
  user: restUser.nullable(),
});

export const restIssuePage = z.array(restIssue).transform((entries) => ({ entries }));

/**
 * Field names and values follow the issue object of GitHub's REST API: its scalar fields, author,
 * labels and assignees.
 */
export type RestIssue = z.infer<typeof restIssue>;
