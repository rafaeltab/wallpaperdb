import { z } from 'zod';
import { count } from './scalars.js';

export const restUser = z.object({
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

export const restLockReason = z.enum(['resolved', 'off-topic', 'too heated', 'spam']);

export const restLabel = z.object({
  archived_at: z.string().nullable(),
  color: z.string(),
  default: z.boolean(),
  description: z.string().nullable(),
  id: count,
  name: z.string(),
  node_id: z.string(),
  url: z.string(),
});

export type RestUser = z.infer<typeof restUser>;
export type RestLabel = z.infer<typeof restLabel>;
