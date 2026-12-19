import { Effect } from 'effect';
import {
  type Intent,
  type Issues,
  type PullRequestObservation,
  Unavailable,
} from '@wallpaperdb/factory-capabilities/job';
import {
  checkMustPass,
  passingChecks,
  rebaseLineage,
  type PublishedRebase,
} from '@wallpaperdb/factory-capabilities/rebase';
import type { SelectedPullRequest, WorkflowJob } from '@wallpaperdb/github-sdk';
import { answered, pullRequestContent } from './content-reads.js';
import { matchingPullRequests } from './pull-request-search.js';
import type { SdkSend } from './sdk-requests.js';
import { observeLanding } from './landing.js';
import { normalizeUnavailable, operationPromise } from './settled-promise.js';
import { GitHubAdapterError } from './errors.js';
import type { RecordCiFailure } from './prerequisites.js';
import {
  ciFailed,
  eligibleChecks,
  hasNewerApplicableFailure,
  headChecks,
  normalizeChecks,
  rebaseChecks,
  retainedApplicableChecks,
  retainedChecksPassed,
  supersededCiComparison,
  type CiEvidence,
} from './checks.js';
const comparisonFields = ['baseRefName', 'headRefName', 'headRefOid', 'state', 'url'] as const;
const publicationFields = [
  ...comparisonFields,
  'baseRefOid',
  'isDraft',
  'mergeable',
  'statusCheckRollup',
] as const;
type ComparisonField = (typeof comparisonFields)[number];
type PublicationField = (typeof publicationFields)[number];
type ComparedPull = Pick<SelectedPullRequest, ComparisonField>;
type PublishedPull = Pick<SelectedPullRequest, PublicationField>;
type HeadChecks = ReturnType<typeof headChecks>;

const pullUrl = /^https:\/\/github.com\/rafaeltab\/wallpaperdb\/pull\/(\d+)$/;
type PublicationPurpose = Parameters<Issues['pullRequest']>[1];
type ReceivedPublication<Pull> = { pull: Pull; revision?: number };
interface PublicationReads<Pull> {
  view(number: number): Effect.Effect<ReceivedPublication<Pull>, Unavailable>;
  find(
    branch: string,
    base?: string
  ): Effect.Effect<readonly ReceivedPublication<Pull>[], Unavailable>;
}

const publicationPromise = <A>(work: (signal: AbortSignal) => Promise<A>) =>
  operationPromise('observe-publication', work);

const publicationSync = <A>(work: () => A) =>
  Effect.try({
    try: work,
    catch: (cause) => new Unavailable({ operation: 'observe-publication', cause }),
  });

export function publication(
  send: SdkSend,
  base: string,
  ignoredCiChecks: Effect.Effect<readonly string[], Unavailable> = Effect.succeed([]),
  rebases: readonly PublishedRebase[] = [],
  ciEvidence: {
    readonly read?: Effect.Effect<CiEvidence, Unavailable>;
    readonly record?: RecordCiFailure;
    readonly revision?: Effect.Effect<number, Unavailable>;
  } = {}
): Issues['pullRequest'] {
  return (intent, purpose, owningUrl) =>
    Effect.gen(function* () {
      const managed = rebases.filter(({ branch }) => branch === intent.branch);
      const options = {
        branch: intent.branch,
        base,
        managed,
        purpose,
        owner: owningUrl,
      };
      const revision = purpose ? undefined : ciEvidence.revision;
      const observedAfterRevision = revision ? yield* revision : undefined;
      if (purpose) {
        const selected = yield* selectPublication(reads(comparisonFields), options);
        if (selected.kind !== 'selected') return selected;
        const identified = identifyPublication(selected, intent, purpose, rebases, base);
        return yield* publicationPromise((signal) =>
          observePublicationProof(send, identified, intent.issue, purpose, signal)
        );
      }
      const selected = yield* selectPublication(reads(publicationFields, revision), options);
      if (selected.kind !== 'selected') return selected;
      const identified = identifyPublication(selected, intent, purpose, rebases, base);
      return yield* observeFullPublication(identified, intent.issue, observedAfterRevision);
    }).pipe(
      normalizeUnavailable('observe-publication'),
      Effect.tapError((error) => Effect.logError(error)),
      Effect.withSpan('factory.github.publication')
    );

  function reads<Field extends PublicationField>(
    fields: readonly Field[],
    revision?: Effect.Effect<number, Unavailable>
  ): PublicationReads<Pick<SelectedPullRequest, Field>> {
    const received = (pull: Pick<SelectedPullRequest, Field>, observed: number | undefined) => ({
      pull,
      revision: observed,
    });
    const current = revision ?? Effect.succeed(undefined);
    return {
      view: (number) =>
        Effect.gen(function* () {
          const pull = yield* publicationPromise((signal) =>
            pullRequestContent(send, number, fields, signal)
          );
          return received(pull, yield* current);
        }),
      find: (branch, base) =>
        Effect.gen(function* () {
          const pulls = yield* publicationPromise((signal) =>
            matchingPullRequests(send, { head: branch, base }, fields, signal)
          );
          const observed = yield* current;
          return pulls.map((pull) => received(pull, observed));
        }),
    };
  }

  function observeFullPublication(
    identified: IdentifiedPublication<PublishedPull>,
    issue: number,
    observedAfterRevision: number | undefined
  ): Effect.Effect<PullRequestObservation, Unavailable> {
    return Effect.gen(function* () {
      const { received, number, identity, targetChanged } = identified;
      const pr = received.pull;
      const rollup = headChecks(pr);
      const failed =
        pr.state === 'OPEN'
          ? rollup.filter(ciFailed).map((check) => ('name' in check ? check.name : check.context))
          : [];
      const observedAtRevision = received.revision;
      const recordFailure = (): Effect.Effect<CiEvidence | undefined, Unavailable> =>
        ciEvidence.record && failed.length
          ? ciEvidence.record({
              pr: number,
              url: pr.url,
              head: pr.headRefOid,
              branch: pr.headRefName,
              target: pr.baseRefName,
              checks: failed,
              ...(observedAfterRevision !== undefined && { observedAfterRevision }),
              ...(observedAtRevision !== undefined && { observedAtRevision }),
            })
          : Effect.succeed(undefined);
      if (targetChanged) {
        yield* recordFailure();
        return { kind: 'ambiguous' };
      }
      const ignoredAtStart = yield* ignoredCiChecks;
      const workflow = yield* publicationPromise((signal) =>
        observeWorkflowJobs(pr.headRefOid, eligibleChecks(rollup, ignoredAtStart), send, signal)
      );
      const landing = yield* publicationPromise((signal) =>
        observeLanding(send, pr, issue, signal)
      );
      const recorded = yield* recordFailure();
      // Provider reads may outlive a settings save. Use the same rules as the recorder.
      const evidence = recorded ?? (ciEvidence.read ? yield* ciEvidence.read : undefined);
      const { staleComparison, latest, reviewedCommit } = resolvePublicationLineage(
        identified,
        pr,
        evidence,
        observedAfterRevision
      );
      const ignored = evidence?.ignored ?? (yield* ignoredCiChecks);
      const { checks, failingNames, passed } = publicationChecks(
        pr,
        number,
        failed,
        ignored,
        evidence,
        observedAfterRevision
      );
      const manual = publicationManual(pr, latest?.target ?? base, landing.landed);
      const progress = yield* checkProgress(checks, workflow);
      return {
        ...identity,
        ...managedPublicationFields(number, latest, reviewedCommit, staleComparison),
        mergeability: mergeabilities[pr.mergeable],
        ci: {
          failed: failingNames.length > 0,
          failingNames,
          progress,
        },
        ready: ready(pr, passed) && !manual && !staleComparison,
        ...landing,
        ...manualPublication(manual, landing.lifecycle),
      };
    });
  }
}

function selectPublication<Pull extends ComparedPull>(
  reads: PublicationReads<Pull>,
  options: {
    branch: string;
    base: string;
    managed: readonly PublishedRebase[];
    purpose: PublicationPurpose;
    owner?: string;
  }
) {
  return Effect.gen(function* () {
    const { branch, base, managed, purpose } = options;
    const candidates = yield* managed.length
      ? managedPublications(reads, {
          branch,
          base,
          owner: options.owner,
          urls: [...new Set(managed.map(({ url }) => url))],
        })
      : findPublications(reads, branch, base);
    if (!candidates) return { kind: 'ambiguous' as const };
    if (candidates.length === 0) return { kind: 'absent' as const };
    if (candidates.length !== 1) return { kind: 'ambiguous' as const };
    const received = candidates[0];
    const target: ComparedPull = received.pull;
    const rebase = managed.find(({ url }) => url === target.url);
    if (!matches(target, branch)) return { kind: 'ambiguous' as const };
    const targetChanged = unexpectedTarget(target, base, rebase);
    if (purpose && targetChanged) return { kind: 'ambiguous' as const };
    const number = yield* publicationSync(() => numberOf(target.url));
    return {
      kind: 'selected' as const,
      received,
      target,
      targetChanged,
      number,
    };
  });
}

function numberOf(url: string) {
  const number = Number(pullUrl.exec(url)?.[1]);
  if (Number.isSafeInteger(number) && number > 0) return number;
  throw new GitHubAdapterError({ message: 'Unsupported publication PR' });
}

interface SelectedPublication<Pull> {
  readonly kind: 'selected';
  readonly received: ReceivedPublication<Pull>;
  readonly target: ComparedPull;
  readonly targetChanged: boolean;
  readonly number: number;
}

function identifyPublication<Pull>(
  selected: SelectedPublication<Pull>,
  intent: Intent,
  purpose: PublicationPurpose,
  rebases: readonly PublishedRebase[],
  base: string
) {
  const { target, number } = selected;
  const lineageFor = (snapshots: readonly PublishedRebase[]) =>
    rebaseLineage(snapshots, {
      pr: number,
      branch: intent.branch,
      head: target.headRefOid,
      target: target.baseRefName,
    });
  const initialLineage = lineageFor(rebases);
  const comparisonBase = initialLineage[0]?.target ?? base;
  const identity = {
    kind: 'found' as const,
    ...(intent.actionId || purpose || initialLineage.length ? { number } : {}),
    url: target.url,
    commit: target.headRefOid,
    base: target.baseRefName,
  };
  return { ...selected, identity, lineageFor, initialLineage, comparisonBase };
}

type IdentifiedPublication<Pull> = ReturnType<typeof identifyPublication<Pull>>;

async function observePublicationProof(
  send: SdkSend,
  { target, identity, comparisonBase }: IdentifiedPublication<ComparedPull>,
  issue: number,
  purpose: NonNullable<PublicationPurpose>,
  signal: AbortSignal
): Promise<PullRequestObservation> {
  if (purpose === 'comparison')
    return target.state !== 'CLOSED' && target.baseRefName === comparisonBase
      ? { ...identity, ready: false, landed: false }
      : { kind: 'ambiguous' };

  const landing = await observeLanding(send, target, issue, signal);
  return {
    ...identity,
    ready: false,
    ...landing,
    comparisonTargetMatched: landing.landed && target.baseRefName === comparisonBase,
  };
}

function resolvePublicationLineage(
  { number, lineageFor, initialLineage }: IdentifiedPublication<PublishedPull>,
  pr: PublishedPull,
  evidence: CiEvidence | undefined,
  observedAfterRevision: number | undefined
) {
  const staleComparison = supersededCiComparison(evidence, number, pr, observedAfterRevision);
  const lineage = evidence?.managedRebases ? lineageFor(evidence.managedRebases) : initialLineage;
  const latest = lineage[0];
  const reviewedCommit = lineage.at(-1)?.previousHead;
  return { staleComparison, latest, reviewedCommit };
}

function managedPublicationFields(
  number: number,
  latest: PublishedRebase | undefined,
  reviewedCommit: string | undefined,
  staleComparison: boolean
) {
  return {
    ...((latest || staleComparison) && { number, managedRebase: true as const }),
    ...(latest &&
      reviewedCommit && {
        reviewedCommit,
        previousHead: latest.previousHead,
        parent: latest.onto,
      }),
  };
}

function publicationChecks(
  pr: PublishedPull,
  number: number,
  failed: readonly string[],
  ignored: readonly string[],
  evidence: CiEvidence | undefined,
  observedAfterRevision: number | undefined
) {
  const checks = eligibleChecks(headChecks(pr), ignored);
  const retained = evidence ? retainedApplicableChecks(evidence, number, pr.headRefOid) : [];
  const passed =
    !(
      evidence && hasNewerApplicableFailure(evidence, number, pr.headRefOid, observedAfterRevision)
    ) &&
    passingChecks(normalizeChecks(checks), ignored) &&
    (!retained.length || retainedChecksPassed(rebaseChecks(checks), retained));
  return { checks, failingNames: failed.filter((name) => !ignored.includes(name)), passed };
}

const mergeabilities = {
  MERGEABLE: 'clean',
  CONFLICTING: 'conflicting',
  UNKNOWN: 'pending',
} as const satisfies Record<SelectedPullRequest['mergeable'], string>;

// The pinned stage comparison stays in the intent; an independent target-head
// advance preserves validation when head/target and conflict freedom still match.
function matches(pr: ComparedPull, branch: string) {
  return pr.headRefName === branch && pullUrl.test(pr.url);
}
function ready(pr: PublishedPull, passed: boolean) {
  return pr.state === 'OPEN' && !pr.isDraft && pr.mergeable === 'MERGEABLE' && passed;
}

const workflowJobsLimit = 100;
/** The facts of a CI job whose change counts as progress. */
function jobFacts({ id, run_id, head_sha, status, conclusion, steps }: WorkflowJob) {
  return {
    id,
    run_id,
    head_sha,
    status,
    conclusion,
    steps: steps.map((step) => ({
      number: step.number,
      status: step.status,
      conclusion: step.conclusion,
      started_at: step.started_at,
      completed_at: step.completed_at,
    })),
  };
}
type ObservedJobs = ReturnType<typeof jobFacts>[];

async function observeWorkflowJobs(
  head: string,
  checks: HeadChecks,
  send: SdkSend,
  signal: AbortSignal
) {
  const jobs = new Map<string, { jobs: ObservedJobs } | { error: unknown }>();
  for (const [run, { requiresProgress }] of workflowJobs(checks)) {
    if (!requiresProgress) continue;
    try {
      // The rollup owns eligibility. The first jobs supply supplementary step progress.
      const result = answered(
        await send(
          'readWorkflowRunJobs',
          (read, options) => read(Number(run), { ...options, limit: workflowJobsLimit }),
          { signal, singlePage: true }
        )
      );
      if (result.jobs.some((job) => job.head_sha !== head || String(job.run_id) !== run))
        throw new GitHubAdapterError({ message: 'Stale CI job observation' });
      jobs.set(run, { jobs: result.jobs.map(jobFacts) });
    } catch (error) {
      signal.throwIfAborted();
      jobs.set(run, { error });
    }
  }
  return jobs;
}

/** The facts of a check whose change counts as progress. */
function checkFacts(check: HeadChecks[number]) {
  if (check.__typename === 'StatusContext') return { context: check.context, state: check.state };
  const { name, status, conclusion, detailsUrl, startedAt, completedAt } = check;
  return { name, status, conclusion, detailsUrl, startedAt, completedAt };
}

function checkProgress(
  checks: HeadChecks,
  jobs: Awaited<ReturnType<typeof observeWorkflowJobs>>
): Effect.Effect<string, Unavailable> {
  return Effect.gen(function* () {
    const progress = checks.map((check) => JSON.stringify(checkFacts(check)));
    const runs = workflowJobs(checks);
    for (const [run, { ids, requiresProgress }] of runs) {
      if (!requiresProgress) continue;
      const observed = jobs.get(run);
      // A settings change can expose a required run after the provider read started.
      if (!observed)
        return yield* Effect.fail(
          new Unavailable({
            operation: 'observe-publication',
            cause: new GitHubAdapterError({
              message: 'Applicable CI job progress was not observed',
            }),
          })
        );
      if ('error' in observed)
        return yield* Effect.fail(
          new Unavailable({ operation: 'observe-publication', cause: observed.error })
        );
      const eligible = observed.jobs.filter((job) => ids.has(String(job.id)));
      if (eligible.length) progress.push(JSON.stringify(eligible.sort((a, b) => a.id - b.id)));
    }
    for (const [run, observed] of jobs) {
      if ('error' in observed && !runs.get(run)?.requiresProgress) {
        yield* Effect.logWarning(
          'CI job progress was unavailable before its required checks were excluded',
          {
            run,
            cause: observed.error,
          }
        );
      }
    }
    return JSON.stringify(progress.sort());
  });
}

function workflowJobs(checks: HeadChecks) {
  const runs = new Map<string, { ids: Set<string>; requiresProgress: boolean }>();
  for (const check of checks) {
    if (!('name' in check)) continue;
    const match = check.detailsUrl?.match(
      /^https:\/\/github.com\/rafaeltab\/wallpaperdb\/actions\/runs\/(\d+)\/job\/(\d+)(?:[?#]|$)/
    );
    const run = match?.[1];
    const job = match?.[2];
    if (!run || !job) continue;
    const jobs = runs.get(run) ?? { ids: new Set<string>(), requiresProgress: false };
    jobs.ids.add(job);
    jobs.requiresProgress ||= checkMustPass(check.name);
    runs.set(run, jobs);
  }
  return runs;
}

function publicationManual(
  pr: { state: string; baseRefName: string },
  base: string,
  landed: boolean
) {
  return pr.state === 'CLOSED' || (pr.baseRefName !== base && !landed);
}

function managedPublications<Pull extends ComparedPull>(
  reads: PublicationReads<Pull>,
  {
    branch,
    base,
    owner,
    urls,
  }: { branch: string; base: string; owner?: string; urls: readonly string[] }
): Effect.Effect<readonly ReceivedPublication<Pull>[] | null, Unavailable> {
  return Effect.gen(function* () {
    if (!owner) {
      const planned = (yield* reads.find(branch, base)).filter(
        ({ pull }) => matches(pull, branch) && pull.baseRefName === base && pull.state !== 'CLOSED'
      );
      if (planned.length) return planned;
      if (urls.length !== 1) return null;
    }
    const url = owner ?? urls[0];
    const number = yield* publicationSync(() => numberOf(url));
    const received = yield* reads.view(number);
    if (received.pull.url !== url)
      return yield* Effect.fail(
        new Unavailable({
          operation: 'observe-publication',
          cause: new GitHubAdapterError({ message: 'Mismatched managed publication PR' }),
        })
      );
    return [received];
  });
}

function findPublications<Pull>(
  reads: PublicationReads<Pull>,
  branch: string,
  base: string
): Effect.Effect<readonly ReceivedPublication<Pull>[], Unavailable> {
  return Effect.gen(function* () {
    const matching = yield* reads.find(branch, base);
    return matching.length === 0 ? yield* reads.find(branch) : matching;
  });
}

function unexpectedTarget(
  pr: { state: string; baseRefName: string; url: string },
  base: string,
  known?: { readonly url: string }
) {
  return pr.state === 'OPEN' && pr.baseRefName !== base && known?.url !== pr.url;
}

function manualPublication(manual: boolean, lifecycle: string | undefined) {
  return manual
    ? {
        manualRecovery: true,
        lifecycle: lifecycle ?? 'PR target changed; manual recovery required',
      }
    : {};
}
