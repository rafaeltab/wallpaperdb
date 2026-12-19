import { z } from 'zod';
import { count } from './scalars.js';

const restUser = z.object({
  avatar_url: z.string(),
  events_url: z.string(),
  followers_url: z.string(),
  following_url: z.string(),
  gists_url: z.string(),
  gravatar_id: z.string().nullable(),
  html_url: z.string(),
  id: count,
  login: z.string(),
  node_id: z.string(),
  organizations_url: z.string(),
  received_events_url: z.string(),
  repos_url: z.string(),
  site_admin: z.boolean(),
  starred_url: z.string(),
  subscriptions_url: z.string(),
  type: z.string(),
  url: z.string(),
  user_view_type: z.string(),
});

const restLabel = z.object({
  archived_at: z.string().nullable(),
  color: z.string(),
  default: z.boolean(),
  description: z.string().nullable(),
  id: count,
  name: z.string(),
  node_id: z.string(),
  url: z.string(),
});

const restIssue = z.object({
  active_lock_reason: z.enum(['resolved', 'off-topic', 'too heated', 'spam']).nullable(),
  assignees: z.array(restUser),
  author_association: z.enum([
    'MEMBER',
    'OWNER',
    'MANNEQUIN',
    'COLLABORATOR',
    'CONTRIBUTOR',
    'FIRST_TIME_CONTRIBUTOR',
    'FIRST_TIMER',
    'NONE',
  ]),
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

export const restIssuesSchema = z.array(restIssue);

/**
 * Field names and values follow the issue object of GitHub's REST API: its scalar fields, author,
 * labels and assignees.
 */
export type RestIssue = z.infer<typeof restIssue>;
export type RestUser = z.infer<typeof restUser>;
export type RestLabel = z.infer<typeof restLabel>;
