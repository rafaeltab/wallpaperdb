import { z } from 'zod';
import { readStackLanding } from './stacks.js';
const sha = z.string().regex(/^[a-f0-9]{40}$/);
type Gh = (args: string[], signal?: AbortSignal) => Promise<unknown>;
/** Verify delivery before observing the issue lifecycle driven by GitHub automation. */
export async function observeLanding(
  gh: Gh,
  pr: { state: string; url: string; baseRefName: string; headRefOid: string },
  issue: number,
  signal?: AbortSignal
) {
  if (pr.state !== 'MERGED')
    return {
      landed: false,
      ...(pr.state === 'CLOSED'
        ? { lifecycle: 'Closed without merge; manual recovery required' }
        : {}),
    };
  const result = await landingEvidence(gh, pr, signal);
  if (!result) return { landed: false, lifecycle: 'Default-branch landing unverified' };
  const linked = z
    .object({
      state: z.enum(['OPEN', 'CLOSED']),
      projectItems: z.array(
        z.object({ title: z.string(), status: z.object({ name: z.string() }).nullable() })
      ),
    })
    .parse(
      await gh(
        [
          'issue',
          'view',
          String(issue),
          '--repo',
          'rafaeltab/wallpaperdb',
          '--json',
          'state,projectItems',
        ],
        signal
      )
    );
  // GitHub's configured closure and Item closed workflows own the completion
  // transition. Never write Done to compensate for failed automation or regress a
  // later Canary/Released state. Missing automation remains visible and pending.
  return { landed: true, lifecycle: lifecycleStatus(linked) };
}
function lifecycleStatus(linked: {
  state: string;
  projectItems: readonly { title: string; status: { name: string } | null }[];
}) {
  const status = linked.projectItems.find((item) => item.title === 'WallpaperDB')?.status?.name;
  return linked.state === 'CLOSED' && ['Done', 'Canary', 'Released'].includes(status ?? '')
    ? `Linked issue closed; project ${status}`
    : `Landing verified; lifecycle automation pending: issue ${linked.state}, project ${status ?? 'missing'}`;
}
const repository = 'rafaeltab/wallpaperdb';
const pullUrl = /^https:\/\/github\.com\/rafaeltab\/wallpaperdb\/pull\/([1-9]\d*)$/;
const merge = z.object({
  merged: z.boolean(),
  merge_commit_sha: sha.nullable(),
  merged_at: z.string().datetime().nullish(),
  html_url: z.string().optional(),
  head: z.object({ sha }).optional(),
  base: z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }).optional() }),
});

export async function landingEvidence(
  gh: Gh,
  pr: { url: string; baseRefName?: string; headRefOid?: string; defaultBranch?: string },
  signal?: AbortSignal
) {
  const number = Number(pullUrl.exec(pr.url)?.[1]);
  if (!Number.isSafeInteger(number)) return null;
  const merged = merge.parse(await gh(['api', `repos/${repository}/pulls/${number}`], signal));
  if (!matchesMerge(merged, pr) || !merged.merge_commit_sha) return null;
  const branch = pr.defaultBranch ?? (await readDefaultBranch(gh, signal));
  if (merged.base.ref !== branch) {
    if (!merged.merged_at || !merged.head) return null;
    const evidence = { number, branch, head: merged.head.sha, mergedAt: merged.merged_at };
    if (!(await readStackLanding(gh, evidence, signal))) return null;
  }
  return { commit: merged.merge_commit_sha, branch, originalHead: merged.head?.sha };
}

async function readDefaultBranch(gh: Gh, signal?: AbortSignal) {
  const response = await gh(['api', `repos/${repository}`], signal);
  return z.object({ default_branch: z.string().min(1) }).parse(response).default_branch;
}

function matchesMerge(
  merged: z.infer<typeof merge>,
  pr: { url: string; baseRefName?: string; headRefOid?: string }
) {
  return (
    merged.merged &&
    merged.html_url === pr.url &&
    merged.base.repo?.full_name === repository &&
    (pr.baseRefName === undefined || merged.base.ref === pr.baseRefName) &&
    (pr.headRefOid === undefined || merged.head?.sha === pr.headRefOid)
  );
}
