import { Effect } from 'effect';
import { z } from 'zod';
import type { ObservedCiFailure } from '../../capabilities/plan/index.js';
import type { Unavailable } from '../../capabilities/job/index.js';
import { runInContext, runSyncInContext } from './context.js';
import { command } from '../../platform/index.js';
import {
  checkRollup,
  ciFailed,
  hasNewerApplicableFailure,
  rebaseChecks,
  retainedApplicableChecks,
  retainedChecksPassed,
  supersededCiComparison,
  type CiEvidence,
} from './checks.js';
import {
  rebaseLineage,
  reusableChecks,
  usableChecks,
  validBranchName,
  type PublishedRebase,
} from '../../capabilities/rebase/index.js';
import { ancestor } from './ancestry.js';
import { containsRequired, type JoinBoundary } from './join-boundary.js';
import { landedPrerequisite, type LandedPrerequisite } from './landed-prerequisite.js';
export interface VerifiedPrerequisite {
  readonly issue: number;
  readonly pr: number;
  readonly commit: string;
  readonly parent?: string;
  readonly branch?: string;
  readonly prBase?: string;
  readonly reviewedCommit?: string;
  readonly context?: string;
  readonly owningThreadId?: string;
}
/** Return the policy and retained failures from the revision used to record the raw observation. */
export type RecordCiFailure = (
  observation: ObservedCiFailure
) => Effect.Effect<CiEvidence, Unavailable>;
const issue = z.object({
  number: z.number(),
  state: z.enum(['OPEN', 'CLOSED']),
  body: z.string(),
  comments: z
    .array(z.object({ author: z.object({ login: z.string() }).nullable(), body: z.string() }))
    .optional(),
});
const pr = z.object({
  url: z.string(),
  headRefOid: z.string(),
  headRefName: z.string(),
  baseRefName: z.string().optional(),
  baseRefOid: z.string().optional(),
  state: z.enum(['OPEN', 'MERGED', 'CLOSED']),
  mergeable: z.string(),
  statusCheckRollup: checkRollup,
});
/** Acceptance and independent review are asserted by the owning completed job or
 * operator configuration. Revalidate their exact PR, CI and linear ancestry here. */
interface Readiness {
  blockersReady: boolean;
  comparisonInvalid?: true;
  prerequisite?: { base: string; prBase: string; evidence: string; pullRequest?: number };
  joinRequired?: boolean;
  joinBoundary?: JoinBoundary;
  blockedReason?: string;
  join?: readonly (VerifiedPrerequisite & {
    branch: string;
    url: string;
    parent?: string;
    prBase?: string;
  })[];
}
interface OpenPrerequisiteObservation {
  readonly assertion: VerifiedPrerequisite;
  readonly current: z.infer<typeof pr>;
  readonly evidence: string;
  readonly startedAt: number | undefined;
}

export async function prerequisiteReadiness(
  config: {
    project: string;
    fetchIncludedCode?: boolean;
    base: string;
    prBase?: string;
    ignoredCiChecks?: Effect.Effect<readonly string[], Unavailable>;
    ciEvidence?: Effect.Effect<CiEvidence, Unavailable>;
    ciRevision?: Effect.Effect<number, Unavailable>;
    recordCiFailure?: RecordCiFailure;
    prerequisites: readonly VerifiedPrerequisite[];
    managedRebases?: Effect.Effect<readonly PublishedRebase[], Unavailable>;
  },
  numbers: readonly number[],
  gh: (args: string[], signal?: AbortSignal) => Promise<unknown>,
  signal?: AbortSignal,
  candidate?: { readonly base: string; readonly prBase?: string }
): Promise<Readiness> {
  if (numbers.length > 100) return { blockersReady: false };
  const observations = [];
  const rebases = await runInContext(config.managedRebases ?? Effect.succeed([]), signal);
  const landed: LandedPrerequisite[] = [];
  for (const number of numbers) {
    const observed = issue.parse(
      await gh(
        [
          'issue',
          'view',
          String(number),
          '--repo',
          'rafaeltab/wallpaperdb',
          '--json',
          'number,state,author,url,body,labels,comments',
        ],
        signal
      )
    );
    if (observed.number !== number) throw new Error('Mismatched prerequisite');
    if (observed.state === 'CLOSED') {
      const delivery = await landedPrerequisite(config.project, number, gh, signal);
      if (!delivery) return { blockersReady: false };
      landed.push(delivery);
      continue;
    }
    const accepted = await openPrerequisite(
      config,
      number,
      issueEvidence(observed),
      rebases,
      gh,
      signal
    );
    if (!accepted) return { blockersReady: false };
    observations.push(accepted);
  }
  const verified = observations.map(({ prerequisite }) => prerequisite);
  const readiness = await selectBase(config, verified, landed, signal);
  const selected = await candidateReadiness(
    config,
    readiness,
    [...verified, ...landed],
    candidate,
    signal
  );
  if (config.ciEvidence && observations.length) {
    const ci = await runInContext(config.ciEvidence, signal);
    const stillVerified = observations.every(({ observation, prerequisite }) => {
      const current = verifyOpenPrerequisite(observation, ci, rebases);
      return current !== null && current.parent === prerequisite.parent;
    });
    if (!stillVerified) return { blockersReady: false };
  }
  return selected;
}
async function openPrerequisite(
  config: {
    project: string;
    fetchIncludedCode?: boolean;
    ignoredCiChecks?: Effect.Effect<readonly string[], Unavailable>;
    ciEvidence?: Effect.Effect<CiEvidence, Unavailable>;
    ciRevision?: Effect.Effect<number, Unavailable>;
    recordCiFailure?: RecordCiFailure;
    prerequisites: readonly VerifiedPrerequisite[];
  },
  number: number,
  evidence: string,
  rebases: readonly PublishedRebase[],
  gh: (args: string[], signal?: AbortSignal) => Promise<unknown>,
  signal?: AbortSignal
) {
  const assertions = config.prerequisites.filter((item) => item.issue === number);
  if (new Set(assertions.map((item) => item.pr)).size !== 1) return null;
  const assertion = assertions[0];
  if (!assertion) return null;
  const observedAfterRevision = config.ciRevision ? runSyncInContext(config.ciRevision) : undefined;
  const response = await gh(
    [
      'pr',
      'view',
      String(assertion.pr),
      '--repo',
      'rafaeltab/wallpaperdb',
      '--json',
      'url,headRefOid,headRefName,baseRefName,baseRefOid,state,mergeable,statusCheckRollup',
    ],
    signal
  );
  const observedAtRevision = config.ciRevision ? runSyncInContext(config.ciRevision) : undefined;
  const current = pr.parse(response);
  const readCi =
    config.ciEvidence ??
    Effect.map(config.ignoredCiChecks ?? Effect.succeed([]), (ignored) => ({
      ignored,
      failures: [],
    }));
  let ci: CiEvidence | undefined;
  if (config.recordCiFailure) {
    const failure = prerequisiteCiFailure(assertion.pr, current, {
      observedAfterRevision,
      observedAtRevision,
    });
    if (failure) ci = await runInContext(config.recordCiFailure(failure), signal);
  }
  ci ??= await runInContext(readCi, signal);
  const observation = { assertion, current, evidence, startedAt: observedAfterRevision };
  const prerequisite = verifyOpenPrerequisite(observation, ci, rebases);
  if (!prerequisite) return null;
  if (config.fetchIncludedCode)
    await command(
      'git',
      ['fetch', '--no-write-fetch-head', 'origin', current.headRefOid],
      config.project,
      signal
    );
  return { observation, prerequisite };
}

function prerequisiteCiFailure(
  prNumber: number,
  current: z.infer<typeof pr>,
  {
    observedAfterRevision,
    observedAtRevision,
  }: { observedAfterRevision: number | undefined; observedAtRevision: number | undefined }
): ObservedCiFailure | undefined {
  if (
    current.state !== 'OPEN' ||
    !current.baseRefName ||
    current.url !== `https://github.com/rafaeltab/wallpaperdb/pull/${prNumber}`
  )
    return undefined;
  const failed = current.statusCheckRollup.filter(ciFailed);
  if (!failed.length) return undefined;
  return {
    pr: prNumber,
    url: current.url,
    head: current.headRefOid,
    branch: current.headRefName,
    target: current.baseRefName,
    checks: failed.map((check) => ('name' in check ? check.name : check.context)),
    ...(observedAfterRevision !== undefined && { observedAfterRevision }),
    ...(observedAtRevision !== undefined && { observedAtRevision }),
  };
}

function verifyOpenPrerequisite(
  { assertion, current, evidence, startedAt }: OpenPrerequisiteObservation,
  ci: CiEvidence,
  rebases: readonly PublishedRebase[]
) {
  if (
    supersededCiComparison(ci, assertion.pr, current, startedAt) ||
    hasNewerApplicableFailure(ci, assertion.pr, current.headRefOid, startedAt)
  )
    return null;
  const lineage =
    current.baseRefName && current.state === 'OPEN'
      ? rebaseLineage(ci.managedRebases ?? rebases, {
          pr: assertion.pr,
          branch: current.headRefName,
          head: current.headRefOid,
          target: current.baseRefName,
        })
      : [];
  const knownFailures = retainedApplicableChecks(ci, assertion.pr, current.headRefOid);
  if (!valid(assertion, current, evidence, ci.ignored, lineage, knownFailures)) return null;
  return {
    ...assertion,
    commit: current.headRefOid,
    branch: current.headRefName,
    url: current.url,
    parent: lineage[0]?.onto ?? current.baseRefOid,
    prBase: current.baseRefName,
  };
}

async function selectBase(
  config: { project: string; base: string; prBase?: string },
  verified: readonly (VerifiedPrerequisite & {
    branch: string;
    url: string;
    parent?: string;
    prBase?: string;
  })[],
  landed: readonly LandedPrerequisite[],
  signal?: AbortSignal
) {
  // Prefer a containing tip. A divergent join must retain the exact operator
  // pin and verified landing facts separately from replayable open PR layers.
  const required = [...verified, ...landed];
  const candidates = [...verified, ...landed.map((item) => ({ ...item, commit: item.tip }))];
  for (const candidate of candidates) {
    if (await containsAll(config, [{ commit: config.base }, ...required], candidate.commit, signal))
      return {
        blockersReady: true,
        prerequisite: {
          base: candidate.commit,
          prBase: candidate.branch,
          ...('pr' in candidate ? { pullRequest: candidate.pr } : {}),
          evidence: JSON.stringify(required),
        },
      };
  }
  if (await containsAll(config, required, config.base, signal))
    return configuredReadiness(config, required);
  return joinReadiness(config, verified, landed, signal);
}
async function joinReadiness(
  config: { project: string; base: string; prBase?: string },
  verified: NonNullable<Readiness['join']>,
  landed: readonly LandedPrerequisite[],
  signal?: AbortSignal
) {
  const boundary: JoinBoundary = {
    base: config.base,
    prBase: config.prBase ?? 'main',
    pin: config.base,
    landed: [...landed],
  };
  for (const candidate of [
    ...landed.map((item) => ({ commit: item.tip, branch: item.branch })),
    ...verified,
  ]) {
    if (!(await containsRequired(config.project, candidate.commit, boundary, signal))) continue;
    // Default/pin are fallback replay boundaries. Existing containing open
    // anchors remain eligible without forcing unrelated default advancement.
    if (landed.some((item) => item.tip === candidate.commit)) {
      boundary.base = candidate.commit;
      boundary.prBase = candidate.branch;
    }
    return { blockersReady: false, joinRequired: true, join: verified, joinBoundary: boundary };
  }
  if (await containsRequired(config.project, config.base, boundary, signal))
    return { blockersReady: false, joinRequired: true, join: verified, joinBoundary: boundary };
  return {
    blockersReady: false,
    blockedReason: 'No verified join boundary contains the operator pin and landed prerequisites',
  };
}
async function containsAll(
  config: { project: string },
  required: readonly { commit: string }[],
  head: string,
  signal?: AbortSignal
) {
  for (const item of required)
    if (!(await ancestor(config.project, item.commit, head, signal))) return false;
  return true;
}

function configuredReadiness(
  config: { base: string; prBase?: string },
  required: readonly { issue: number; commit: string }[]
) {
  return required.length
    ? {
        blockersReady: true,
        prerequisite: {
          base: config.base,
          prBase: config.prBase ?? 'main',
          evidence: JSON.stringify(required),
        },
      }
    : { blockersReady: true };
}
function valid(
  assertion: VerifiedPrerequisite,
  current: z.infer<typeof pr>,
  body: string,
  ignored: readonly string[],
  lineage: readonly PublishedRebase[],
  knownFailures: readonly string[]
) {
  const reviewed = reviewedPrerequisiteCommit(assertion, lineage);
  const accepted =
    current.headRefOid === assertion.commit ||
    lineage.some(({ previousHead }) => previousHead === assertion.commit);
  const checks = rebaseChecks(current.statusCheckRollup);

  return (
    /^[a-f0-9]{40}$/.test(assertion.commit) &&
    accepted &&
    eligiblePrerequisitePullRequest(assertion, current, lineage) &&
    (recordedEvidence(body, current.url, assertion.commit) ||
      (lineage.length > 0 && recordedEvidence(body, current.url, reviewed))) &&
    retainedChecksPassed(checks, knownFailures) &&
    usableChecks(checks, knownFailures.length ? [] : reusableChecks(lineage), ignored)
  );
}
function reviewedPrerequisiteCommit(
  assertion: VerifiedPrerequisite,
  lineage: readonly PublishedRebase[]
) {
  const original = lineage.at(-1)?.previousHead;
  return lineage.length
    ? (assertion.reviewedCommit ?? original ?? assertion.commit)
    : assertion.commit;
}
function eligiblePrerequisitePullRequest(
  assertion: Pick<VerifiedPrerequisite, 'pr'>,
  current: z.infer<typeof pr>,
  lineage: readonly PublishedRebase[]
) {
  return (
    current.state !== 'CLOSED' &&
    current.mergeable === 'MERGEABLE' &&
    current.url === `https://github.com/rafaeltab/wallpaperdb/pull/${assertion.pr}` &&
    (lineage.length > 0
      ? validBranchName(current.headRefName)
      : /^[A-Za-z0-9][A-Za-z0-9/_.-]*$/.test(current.headRefName))
  );
}
function recordedEvidence(body: string, url: string, commit: string) {
  return body.includes(url) && body.includes(commit);
}
function issueEvidence(observed: z.infer<typeof issue>) {
  return [
    observed.body,
    ...(observed.comments ?? []).filter(trustedComment).map((comment) => comment.body),
  ].join('\n');
}
function trustedComment(comment: { author: { login: string } | null }) {
  return comment.author && ['rafaeltab', 'zero-two-rafaeltab'].includes(comment.author.login);
}

async function candidateReadiness(
  config: { project: string; base: string },
  readiness: Readiness,
  required: readonly { commit: string }[],
  candidate: { base: string; prBase?: string } | undefined,
  signal?: AbortSignal
): Promise<Readiness> {
  if (!candidate || !readiness.blockersReady || !readiness.prerequisite) return readiness;
  if (!(await validCandidate(config, required, readiness.prerequisite, candidate, signal)))
    return { ...readiness, blockersReady: false, prerequisite: undefined, comparisonInvalid: true };
  return { ...readiness, prerequisite: { ...readiness.prerequisite, base: candidate.base } };
}
async function validCandidate(
  config: { project: string; base: string },
  required: readonly { commit: string }[],
  current: { base: string; prBase: string },
  candidate: { base: string; prBase?: string },
  signal?: AbortSignal
) {
  if (!/^[a-f0-9]{40}$/.test(candidate.base)) return false;
  if (candidate.prBase !== undefined && candidate.prBase !== current.prBase) return false;
  if (!(await ancestor(config.project, config.base, candidate.base, signal))) return false;
  for (const item of required)
    if (!(await ancestor(config.project, item.commit, candidate.base, signal))) return false;
  // Only retain a comparison on the currently certified lineage. A changed or
  // divergent proof is not permission to rebase or rewrite the reservation.
  return ancestor(config.project, candidate.base, current.base, signal);
}
