import { Effect } from 'effect';
import { z } from 'zod';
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
import { observeLanding } from './landing.js';
import { contextualPromise } from './context.js';
import type { RecordCiFailure } from './prerequisites.js';
import {
  ciFailed,
  eligibleChecks,
  hasNewerApplicableFailure,
  normalizeChecks,
  rebaseChecks,
  retainedApplicableChecks,
  retainedChecksPassed,
  supersededCiComparison,
  type CiEvidence,
} from './checks.js';
const comparisonSchema = z.object({
  url: z.string().url(),
  headRefName: z.string(),
  baseRefName: z.string(),
  headRefOid: z.string().regex(/^[a-f0-9]{40}$/),
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
});
const schema = comparisonSchema.extend({
  baseRefOid: z.string(),
  mergeable: z.string(),
  isDraft: z.boolean(),
  statusCheckRollup: z.array(
    z.union([
      z.object({
        name: z.string(),
        status: z.string(),
        conclusion: z.string().nullable(),
        detailsUrl: z.string().optional(),
        startedAt: z.string().optional(),
        completedAt: z.string().optional(),
      }),
      z.object({ context: z.string(), state: z.string() }),
    ])
  ),
});

const comparisonFields = 'url,headRefName,baseRefName,headRefOid,state';
const publicationFields =
  'url,headRefName,baseRefName,headRefOid,baseRefOid,state,mergeable,isDraft,statusCheckRollup';
const pullUrl = /^https:\/\/github.com\/rafaeltab\/wallpaperdb\/pull\/(\d+)$/;
type GitHubRead = (args: string[], signal?: AbortSignal) => Promise<unknown>;
type PublicationPurpose = Parameters<Issues['pullRequest']>[1];
type ReceivedPublication = { value: unknown; revision?: number };
type ReadPublication = (args: string[]) => Effect.Effect<ReceivedPublication, Unavailable>;

const publicationPromise = <A>(work: (signal: AbortSignal) => Promise<A>) =>
  contextualPromise({
    try: work,
    catch: (cause) => new Unavailable({ operation: 'observe-publication', cause }),
  });

const publicationSync = <A>(work: () => A) =>
  Effect.try({
    try: work,
    catch: (cause) => new Unavailable({ operation: 'observe-publication', cause }),
  });

export function publication(
  gh: GitHubRead,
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
      const fields = purpose ? comparisonFields : publicationFields;
      const managed = rebases.filter(({ branch }) => branch === intent.branch);
      const revision = purpose ? undefined : ciEvidence.revision;
      const observedAfterRevision = revision ? yield* revision : undefined;
      const receive: ReadPublication = (args) =>
        Effect.gen(function* () {
          const value = yield* publicationPromise((signal) => gh(args, signal));
          return { value, revision: revision ? yield* revision : undefined };
        });
      const prs = yield* managed.length
        ? managedPublications(receive, {
            branch: intent.branch,
            base,
            fields,
            owner: owningUrl,
            urls: [...new Set(managed.map(({ url }) => url))],
          })
        : findPublications(receive, intent.branch, base, fields);
      const selected = yield* publicationSync(() =>
        selectPublication(prs, {
          branch: intent.branch,
          base,
          managed,
          purpose,
        })
      );
      if (selected.kind !== 'selected') return selected;
      const identified = identifyPublication(selected, intent, purpose, rebases, base);
      if (purpose === 'comparison' || purpose === 'landing')
        return yield* publicationPromise((signal) =>
          observePublicationProof(gh, identified, intent.issue, purpose, signal)
        );
      return yield* observeFullPublication(identified, intent.issue, observedAfterRevision);
    }).pipe(
      Effect.mapError((error) =>
        error.operation === 'observe-publication'
          ? error
          : new Unavailable({ operation: 'observe-publication', cause: error })
      ),
      Effect.tapError((error) => Effect.logError(error)),
      Effect.withSpan('factory.github.publication')
    );

  function observeFullPublication(
    identified: IdentifiedPublication,
    issue: number,
    observedAfterRevision: number | undefined
  ): Effect.Effect<PullRequestObservation, Unavailable> {
    return Effect.gen(function* () {
      const { received, number, identity, targetChanged } = identified;
      const pr = yield* publicationSync(() => schema.parse(received.value));
      const failed =
        pr.state === 'OPEN'
          ? pr.statusCheckRollup
              .filter(ciFailed)
              .map((check) => ('name' in check ? check.name : check.context))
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
        observeWorkflowJobs(
          pr.headRefOid,
          eligibleChecks(pr.statusCheckRollup, ignoredAtStart),
          gh,
          signal
        )
      );
      const landing = yield* publicationPromise((signal) => observeLanding(gh, pr, issue, signal));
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
        mergeability: publicationMergeability(pr.mergeable),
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

function selectPublication(
  candidates: readonly ReceivedPublication[] | null,
  options: {
    branch: string;
    base: string;
    managed: readonly PublishedRebase[];
    purpose: PublicationPurpose;
  }
) {
  if (!candidates) return { kind: 'ambiguous' as const };
  if (candidates.length === 0) return { kind: 'absent' as const };
  if (candidates.length !== 1) return { kind: 'ambiguous' as const };
  const received = candidates[0];
  const target = comparisonSchema.parse(received.value);
  const { branch, base, managed, purpose } = options;
  const rebase = managed.find(({ url }) => url === target.url);
  if (!matches(target, branch)) return { kind: 'ambiguous' as const };
  const targetChanged = unexpectedTarget(target, base, rebase);
  if (purpose && targetChanged) return { kind: 'ambiguous' as const };
  const number = z
    .number()
    .int()
    .positive()
    .safe()
    .parse(Number(pullUrl.exec(target.url)?.[1]));
  return { kind: 'selected' as const, received, target, targetChanged, number };
}

type SelectedPublication = Extract<ReturnType<typeof selectPublication>, { kind: 'selected' }>;

function identifyPublication(
  selected: SelectedPublication,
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

type IdentifiedPublication = ReturnType<typeof identifyPublication>;

async function observePublicationProof(
  gh: GitHubRead,
  { target, identity, comparisonBase }: IdentifiedPublication,
  issue: number,
  purpose: NonNullable<PublicationPurpose>,
  signal: AbortSignal
): Promise<PullRequestObservation> {
  if (purpose === 'comparison')
    return target.state !== 'CLOSED' && target.baseRefName === comparisonBase
      ? { ...identity, ready: false, landed: false }
      : { kind: 'ambiguous' };

  const landing = await observeLanding(gh, target, issue, signal);
  return {
    ...identity,
    ready: false,
    ...landing,
    comparisonTargetMatched: landing.landed && target.baseRefName === comparisonBase,
  };
}

function resolvePublicationLineage(
  { number, lineageFor, initialLineage }: IdentifiedPublication,
  pr: z.infer<typeof schema>,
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
  pr: z.infer<typeof schema>,
  number: number,
  failed: readonly string[],
  ignored: readonly string[],
  evidence: CiEvidence | undefined,
  observedAfterRevision: number | undefined
) {
  const checks = eligibleChecks(pr.statusCheckRollup, ignored);
  const retained = evidence ? retainedApplicableChecks(evidence, number, pr.headRefOid) : [];
  const passed =
    !(
      evidence && hasNewerApplicableFailure(evidence, number, pr.headRefOid, observedAfterRevision)
    ) &&
    passingChecks(normalizeChecks(checks), ignored) &&
    (!retained.length || retainedChecksPassed(rebaseChecks(checks), retained));
  return { checks, failingNames: failed.filter((name) => !ignored.includes(name)), passed };
}

function publicationMergeability(
  state: string
): Extract<PullRequestObservation, { kind: 'found' }>['mergeability'] {
  switch (state) {
    case 'MERGEABLE':
      return 'clean';
    case 'CONFLICTING':
      return 'conflicting';
    case 'UNKNOWN':
      return 'pending';
    default:
      return 'unknown';
  }
}

// The pinned stage comparison stays in the intent; an independent target-head
// advance preserves validation when head/target and conflict freedom still match.
function matches(pr: z.infer<typeof comparisonSchema>, branch: string) {
  return pr.headRefName === branch && pullUrl.test(pr.url);
}
function ready(pr: z.infer<typeof schema>, passed: boolean) {
  return pr.state === 'OPEN' && !pr.isDraft && pr.mergeable === 'MERGEABLE' && passed;
}

const workflowJobsPageSize = 100;
const jobsSchema = z.object({
  total_count: z.number().int(),
  jobs: z.array(
    z.object({
      id: z.number().int(),
      run_id: z.number().int(),
      head_sha: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
      steps: z.array(
        z.object({
          number: z.number().int(),
          status: z.string(),
          conclusion: z.string().nullable(),
          started_at: z.string().nullable(),
          completed_at: z.string().nullable(),
        })
      ),
    })
  ),
});
type WorkflowJobs = z.infer<typeof jobsSchema>['jobs'];

async function observeWorkflowJobs(
  head: string,
  checks: z.infer<typeof schema>['statusCheckRollup'],
  gh: GitHubRead,
  signal: AbortSignal
) {
  const jobs = new Map<string, { jobs: WorkflowJobs } | { error: unknown }>();
  for (const [run, { requiresProgress }] of workflowJobs(checks)) {
    if (!requiresProgress) continue;
    try {
      const result = jobsSchema.parse(
        await gh(
          [
            'api',
            `repos/rafaeltab/wallpaperdb/actions/runs/${run}/jobs?per_page=${workflowJobsPageSize}&filter=latest`,
          ],
          signal
        )
      );
      // The rollup owns eligibility. A full first page supplies supplementary step progress.
      if (
        Math.min(result.total_count, workflowJobsPageSize) !== result.jobs.length ||
        result.jobs.some((job) => job.head_sha !== head || String(job.run_id) !== run)
      )
        throw new Error('Incomplete or stale CI job observation');
      jobs.set(run, { jobs: result.jobs });
    } catch (error) {
      signal.throwIfAborted();
      jobs.set(run, { error });
    }
  }
  return jobs;
}

function checkProgress(
  checks: z.infer<typeof schema>['statusCheckRollup'],
  jobs: Awaited<ReturnType<typeof observeWorkflowJobs>>
): Effect.Effect<string, Unavailable> {
  return Effect.gen(function* () {
    const progress = checks.map((check) => JSON.stringify(check));
    const runs = workflowJobs(checks);
    for (const [run, { ids, requiresProgress }] of runs) {
      if (!requiresProgress) continue;
      const observed = jobs.get(run);
      // A settings change can expose a required run after the provider read started.
      if (!observed)
        return yield* Effect.fail(
          new Unavailable({
            operation: 'observe-publication',
            cause: new Error('Applicable CI job progress was not observed'),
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

function workflowJobs(checks: z.infer<typeof schema>['statusCheckRollup']) {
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

function managedPublications(
  receive: ReadPublication,
  options: {
    branch: string;
    base: string;
    fields: string;
    owner?: string;
    urls: readonly string[];
  }
): Effect.Effect<ReceivedPublication[] | null, Unavailable> {
  return Effect.gen(function* () {
    const { branch, base, fields, owner, urls } = options;
    if (!owner) {
      const candidates = yield* publicationCandidates(receive, branch, base, fields);
      const planned = yield* publicationSync(() =>
        candidates.filter(({ value }) => {
          const pr = comparisonSchema.parse(value);
          return matches(pr, branch) && pr.baseRefName === base && pr.state !== 'CLOSED';
        })
      );
      if (planned.length) return planned;
      if (urls.length !== 1) return null;
    }
    const url = owner ?? urls[0];
    const number = yield* publicationSync(() =>
      z
        .number()
        .int()
        .positive()
        .safe()
        .parse(Number(pullUrl.exec(url)?.[1]))
    );
    const pr = yield* receive([
      'pr',
      'view',
      String(number),
      '--repo',
      'rafaeltab/wallpaperdb',
      '--json',
      fields,
    ]);
    const parsedUrl = yield* publicationSync(() => comparisonSchema.parse(pr.value).url);
    if (parsedUrl !== url)
      return yield* Effect.fail(
        new Unavailable({
          operation: 'observe-publication',
          cause: new Error('Mismatched managed publication PR'),
        })
      );
    return [pr];
  });
}

function findPublications(
  receive: ReadPublication,
  branch: string,
  base: string,
  fields: string
): Effect.Effect<ReceivedPublication[], Unavailable> {
  return Effect.gen(function* () {
    const matching = yield* publicationCandidates(receive, branch, base, fields);
    if (matching.length === 0)
      return yield* publicationCandidates(receive, branch, undefined, fields);
    return matching;
  });
}
function publicationCandidates(
  receive: ReadPublication,
  branch: string,
  base: string | undefined,
  fields: string
): Effect.Effect<ReceivedPublication[], Unavailable> {
  return Effect.gen(function* () {
    const { value, revision } = yield* receive([
      'pr',
      'list',
      '--repo',
      'rafaeltab/wallpaperdb',
      '--state',
      'all',
      '--head',
      branch,
      ...(base ? ['--base', base] : []),
      '--json',
      fields,
    ]);
    return yield* publicationSync(() =>
      z
        .array(z.unknown())
        .parse(value)
        .map((item) => ({ value: item, revision }))
    );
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
