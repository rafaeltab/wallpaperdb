import { z } from 'zod';

const tip = z.object({ oid: z.string() });

export const defaultBranchSelection = `defaultBranchRef {
      name
      target {
        oid
      }
    }`;

export const defaultBranch = z
  .object({ name: z.string(), target: tip })
  .transform(({ name, target }) => ({ name, oid: target.oid }))
  .nullable();

export const branchTip = z
  .object({ target: tip.nullable() })
  .transform(({ target }) => target?.oid ?? null)
  .nullable();
