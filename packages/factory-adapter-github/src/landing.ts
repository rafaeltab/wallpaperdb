import type { Issue, PullRequestMerge } from '@wallpaperdb/github-sdk';
import { answered, issueContent } from './content-reads.js';
import { chosenOption } from './project-status.js';
import type { SdkSend } from './sdk-requests.js';
import { readStackLanding } from './stacks.js';
/** Verify delivery before observing the issue lifecycle driven by GitHub automation. */
export async function observeLanding(
  send: SdkSend,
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
  const result = await landingEvidence(send, pr, signal);
  if (!result) return { landed: false, lifecycle: 'Default-branch landing unverified' };
  const linked = await issueContent(send, issue, ['projectItems', 'state'], signal, ['Status']);
  // GitHub's configured closure and Item closed workflows own the completion
  // transition. Never write Done to compensate for failed automation or regress a
  // later Canary/Released state. Missing automation remains visible and pending.
  return { landed: true, lifecycle: lifecycleStatus(linked) };
}
function lifecycleStatus(linked: Pick<Issue, 'projectItems' | 'state'>) {
  const item = linked.projectItems.find(({ project }) => project.title === 'WallpaperDB');
  const status = item && chosenOption(item, 'Status')?.name;
  return linked.state === 'CLOSED' && ['Done', 'Canary', 'Released'].includes(status ?? '')
    ? `Linked issue closed; project ${status}`
    : `Landing verified; lifecycle automation pending: issue ${linked.state}, project ${status ?? 'missing'}`;
}
const repository = 'rafaeltab/wallpaperdb';
const pullUrl = /^https:\/\/github\.com\/rafaeltab\/wallpaperdb\/pull\/([1-9]\d*)$/;
export async function landingEvidence(
  send: SdkSend,
  pr: { url: string; baseRefName?: string; headRefOid?: string; defaultBranch?: string },
  signal?: AbortSignal
) {
  const number = Number(pullUrl.exec(pr.url)?.[1]);
  if (!Number.isSafeInteger(number)) return null;
  const merged = answered(
    await send('readPullRequestMerge', (read, options) => read(number, options), { signal })
  );
  if (!matchesMerge(merged, pr) || !merged.merge_commit_sha) return null;
  const branch = pr.defaultBranch ?? merged.base.repo.default_branch;
  if (merged.base.ref !== branch) {
    if (!merged.merged_at) return null;
    const evidence = { number, branch, head: merged.head.sha, mergedAt: merged.merged_at };
    if (!(await readStackLanding(send, evidence, signal))) return null;
  }
  return { commit: merged.merge_commit_sha, branch, originalHead: merged.head.sha };
}

function matchesMerge(
  merged: PullRequestMerge,
  pr: { url: string; baseRefName?: string; headRefOid?: string }
) {
  return (
    merged.merged &&
    merged.html_url === pr.url &&
    merged.base.repo.full_name === repository &&
    (pr.baseRefName === undefined || merged.base.ref === pr.baseRefName) &&
    (pr.headRefOid === undefined || merged.head.sha === pr.headRefOid)
  );
}
