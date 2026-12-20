import { z } from 'zod';
import { count } from '../objects/scalars.js';

export const commitRelation = z.object({
  ahead_by: count,
  behind_by: count,
  merge_base_commit: z.object({ sha: z.string() }),
  status: z.enum(['diverged', 'ahead', 'behind', 'identical']),
});

/** How a head stands to its base, in the words of the comparison object of GitHub's REST API. */
export type CommitRelation = z.infer<typeof commitRelation>;
