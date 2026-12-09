import { Effect } from 'effect';
import { z } from 'zod';
import type { ObservedCiFailure } from '@wallpaperdb/factory-capabilities/plan';
import { Unavailable } from '@wallpaperdb/factory-capabilities/job';
import { operationPromise } from './settled-promise.js';
import { command } from '@wallpaperdb/factory-platform';
import { GitHubAdapterError } from './errors.js';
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
} from '@wallpaperdb/factory-capabilities/rebase';
import { ancestor } from './ancestry.js';
import { landedPrerequisite, type LandedPrerequisite } from './landed-prerequisite.js';
import {
  prerequisiteVerdict,
  type AdmissionEvidence,
} from '@wallpaperdb/factory-capabilities/admission';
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
/** Admission evidence whose published record keeps the factory's review and ownership context. */
export type SyncedEvidence = AdmissionEvidence & {
  readonly published: readonly VerifiedPrerequisite[];
};
/** Return the policy and retained failures from the revision used to record the raw observation. */
export type RecordCiFailure = (
  observation: ObservedCiFailure
) => Effect.Effect<CiEvidence, Unavailable>;
const issue = z.object({
  number: z.number(),
  state: z.enum(['OPEN', 'CLOSED']),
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
  /** Verified required code exists, but no single publication or the pin contains it. */
  divergent?: true;
  comparisonInvalid?: true;
  prerequisite?: { base: string; prBase: string; evidence: string; pullRequest?: number };
  blockedReason?: string;
}
interface OpenPrerequisiteObservation {
  readonly assertion: VerifiedPrerequisite;
  readonly current: z.infer<typeof pr>;
  readonly startedAt: number | undefined;
}
type OpenPrerequisite = Parameters<typeof selectBase>[1][number];

/** Satisfaction comes from the admission verdict over one complete sync, without GitHub reads. */
async function syncedReadiness(
  config: {
    project: string;
    fetchIncludedCode?: boolean;
    base: string;
    prBase?: string;
    prerequisites: readonly VerifiedPrerequisite[];
  },
  synced: SyncedEvidence,
  numbers: readonly number[],
  signal: AbortSignal | undefined,
  candidate: { readonly base: string; readonly prBase?: string } | undefined
): Promise<Readiness> {
  const verdict = prerequisiteVerdict(numbers, { ...synced, published: config.prerequisites });
  if (!verdict.ready) return { blockersReady: false, blockedReason: verdict.reason };
  const verified: OpenPrerequisite[] = [];
  const landed: LandedPrerequisite[] = [];
  for (const proof of verdict.proofs) {
    if (proof.basis === 'verified-landed') {
      const { issue, pr, url, branch, tip, mergeCommit, commit } = proof;
      landed.push({ issue, pr, commit: mergeCommit, originalHead: commit, url, branch, tip });
      continue;
    }
    const assertion = config.prerequisites.find(
      (item) => item.issue === proof.issue && item.pr === proof.pr
    );
    if (!assertion) return { blockersReady: false };
    const { commit, branch, url, parent, prBase } = proof;
    verified.push({ ...assertion, commit, branch, url, parent, prBase });
    if (config.fetchIncludedCode)
      await command(
        'git',
        ['fetch', '--no-write-fetch-head', 'origin', commit],
        config.project,
        signal
      );
  }
  const readiness = await selectBase(config, verified, landed, signal);
  return candidateReadiness(config, readiness, [...verified, ...landed], candidate, signal);
}

const inspectPromise = <A>(work: (signal: AbortSignal) => Promise<A>) =>
  operationPromise('inspect-issue', work);

export function prerequisiteReadiness(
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
    /** Verify from the latest complete sync. Absent for work that is already admitted. */
    syncedEvidence?: SyncedEvidence;
  },
  numbers: readonly number[],
  gh: (args: string[], signal?: AbortSignal) => Promise<unknown>,
  candidate?: { readonly base: string; readonly prBase?: string }
): Effect.Effect<Readiness, Unavailable> {
  return Effect.gen(function* () {
    if (numbers.length > 100) return { blockersReady: false };
    if (config.syncedEvidence) {
      const synced = config.syncedEvidence;
      return yield* inspectPromise((signal) =>
        syncedReadiness(config, synced, numbers, signal, candidate)
      );
    }
    const observations: OpenPrerequisiteResult[] = [];
    const rebases = yield* config.managedRebases ?? Effect.succeed([]);
    const landed: LandedPrerequisite[] = [];
    for (const number of numbers) {
      const observed = yield* inspectPromise(async (signal) =>
        issue.parse(
          await gh(
            [
              'issue',
              'view',
              String(number),
              '--repo',
              'rafaeltab/wallpaperdb',
              '--json',
              'number,state',
            ],
            signal
          )
        )
      );
      if (observed.number !== number)
        return yield* Effect.fail(
          new Unavailable({
            operation: 'inspect-issue',
            cause: new GitHubAdapterError({ message: 'Mismatched prerequisite' }),
          })
        );
      if (observed.state === 'CLOSED') {
        const delivery = yield* inspectPromise((signal) =>
          landedPrerequisite(config.project, number, gh, signal)
        );
        if (!delivery) return { blockersReady: false };
        landed.push(delivery);
        continue;
      }
      const accepted = yield* openPrerequisite(config, number, rebases, gh);
      if (!accepted) return { blockersReady: false };
      observations.push(accepted);
    }
    const verified = observations.map(({ prerequisite }) => prerequisite);
    const selected = yield* inspectPromise(async (signal) => {
      const readiness = await selectBase(config, verified, landed, signal);
      return candidateReadiness(config, readiness, [...verified, ...landed], candidate, signal);
    });
    return (yield* stillVerified(config.ciEvidence, observations, rebases))
      ? selected
      : { blockersReady: false };
  });
}
type OpenPrerequisiteResult = NonNullable<Effect.Success<ReturnType<typeof openPrerequisite>>>;
/** CI can move while the base is selected; the accepted prerequisites must still verify. */
function stillVerified(
  ciEvidence: Effect.Effect<CiEvidence, Unavailable> | undefined,
  observations: readonly OpenPrerequisiteResult[],
  rebases: readonly PublishedRebase[]
): Effect.Effect<boolean, Unavailable> {
  if (!ciEvidence || !observations.length) return Effect.succeed(true);
  return Effect.map(ciEvidence, (ci) =>
    observations.every(({ observation, prerequisite }) => {
      const current = verifyOpenPrerequisite(observation, ci, rebases);
      return current !== null && current.parent === prerequisite.parent;
    })
  );
}
function openPrerequisite(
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
  rebases: readonly PublishedRebase[],
  gh: (args: string[], signal?: AbortSignal) => Promise<unknown>
) {
  return Effect.gen(function* () {
    const assertions = config.prerequisites.filter((item) => item.issue === number);
    if (new Set(assertions.map((item) => item.pr)).size !== 1) return null;
    const assertion = assertions[0];
    if (!assertion) return null;
    const observedAfterRevision = config.ciRevision ? yield* config.ciRevision : undefined;
    const response = yield* inspectPromise((signal) =>
      gh(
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
      )
    );
    const observedAtRevision = config.ciRevision ? yield* config.ciRevision : undefined;
    const current = yield* Effect.try({
      try: () => pr.parse(response),
      catch: (cause) => new Unavailable({ operation: 'inspect-issue', cause }),
    });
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
      if (failure) ci = yield* config.recordCiFailure(failure);
    }
    ci ??= yield* readCi;
    const observation = { assertion, current, startedAt: observedAfterRevision };
    const prerequisite = verifyOpenPrerequisite(observation, ci, rebases);
    if (!prerequisite) return null;
    if (config.fetchIncludedCode)
      yield* inspectPromise((signal) =>
        command(
          'git',
          ['fetch', '--no-write-fetch-head', 'origin', current.headRefOid],
          config.project,
          signal
        )
      );
    return { observation, prerequisite };
  });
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
  { assertion, current, startedAt }: OpenPrerequisiteObservation,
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
  if (!valid(assertion, current, ci.ignored, lineage, knownFailures)) return null;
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
  // Prefer a containing tip. Divergent required code needs explicit rebase actions.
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
  return {
    blockersReady: false,
    divergent: true as const,
    blockedReason: 'No verified prerequisite publication contains all required code',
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
  ignored: readonly string[],
  lineage: readonly PublishedRebase[],
  knownFailures: readonly string[]
) {
  const accepted =
    current.headRefOid === assertion.commit ||
    lineage.some(({ previousHead }) => previousHead === assertion.commit);
  const checks = rebaseChecks(current.statusCheckRollup);

  return (
    /^[a-f0-9]{40}$/.test(assertion.commit) &&
    accepted &&
    eligiblePrerequisitePullRequest(assertion, current, lineage) &&
    retainedChecksPassed(checks, knownFailures) &&
    usableChecks(checks, knownFailures.length ? [] : reusableChecks(lineage), ignored)
  );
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
