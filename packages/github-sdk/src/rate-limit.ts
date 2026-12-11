import { z } from 'zod';

const count = z.number().int().nonnegative().safe();

const resourceQuota = z
  .object({ limit: count, used: count, remaining: count, reset: count })
  .transform(({ reset, ...quota }, context) => {
    const instant = new Date(reset * 1000);
    if (Number.isNaN(instant.getTime())) {
      context.addIssue({ code: 'custom', message: 'The reset time is out of range' });
      return z.NEVER;
    }
    return { ...quota, resetAt: instant.toISOString() };
  });

export const rateLimitSchema = z.object({
  resources: z.record(resourceQuota),
  rate: resourceQuota,
});

export type ResourceQuota = z.infer<typeof resourceQuota>;

/** `resources` is keyed by GitHub's resource name, such as `core`, `graphql` or `search`. */
export type RateLimit = z.infer<typeof rateLimitSchema>;
