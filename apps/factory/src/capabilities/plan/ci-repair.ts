import { Effect } from 'effect';
import type { Unavailable } from '../job/index.js';
import { comparisonChanged, type PublishedRebase } from '../rebase/index.js';
import type { ActionRecord, CiFailureObservation, CiRepairAction } from './contract/actions.js';
import { failAction, repairComparison } from './action-plan.js';
import type { ActionRunner } from './action-runner.js';
import {
  observedRepairFailure,
  workerVerifiedCi,
  type CiFailureEvidence,
  type CiRepairComparisonEvidence,
  type ObservedCiFailure,
  type RepairObservation,
  type ScheduleState,
  type ScheduleStatus,
  type ScheduleStore,
} from './contract.js';

const reopenProbeInterval = 15 * 60 * 1000;

type RepairSource = {
  id: string;
  revision: number;
  observedRevision?: number;
  advancedRevision?: number;
  confirmedRevision?: number;
  comparison: PublishedRebase;
  publishedHead: string;
  retired?: true;
  recheckAt?: number;
};
type PassingObservation = Extract<RepairObservation, { kind: 'passing' }>;
type SupersededObservation = Extract<RepairObservation, { kind: 'superseded' }>;
type DepartedObservation = Extract<RepairObservation, { kind: 'closed' | 'superseded' }>;

function sameRepairSource(left: RepairSource | undefined, right: RepairSource | undefined) {
  return (
    left?.id === right?.id &&
    left?.comparison.head === right?.comparison.head &&
    left?.observedRevision === right?.observedRevision &&
    left?.retired === right?.retired
  );
}

function verifiedAdvancedFailureOnHead(record: ActionRecord, expectedHead: string | undefined) {
  return record.advancedFailures?.find(({ head, verified }) => head === expectedHead && verified);
}

function hasSettledRepairHistoryOnHead(record: ActionRecord, head: string) {
  return (
    (record.state === 'failed' || record.state === 'published') &&
    verifiedAdvancedFailureOnHead(record, head) !== undefined
  );
}

function repairFailureOnHead(record: ActionRecord, head: string) {
  if (record.action.kind !== 'ci-repair') return undefined;
  if (record.action.head === head)
    return { checks: record.failingChecks ?? [], observedRevision: record.failureObservedRevision };
  return verifiedAdvancedFailureOnHead(record, head);
}

function publishedRepairSources(plan: readonly ActionRecord[]) {
  const sources = new Map<string, RepairSource>();
  for (const record of plan) {
    if (
      record.state !== 'published' ||
      (record.action.kind !== 'rebase' && record.action.kind !== 'ci-repair')
    )
      continue;
    const { pr, url, head, rebase } = record.result;
    if (!rebase) continue;
    const comparison = { pr, url, head, ...rebase };
    if (record.action.kind === 'rebase' && !comparisonChanged(comparison)) continue;
    sources.set(record.action.id, {
      id: record.action.id,
      revision: record.publishedRevision ?? 0,
      observedRevision: record.repairObservedRevision,
      confirmedRevision: record.repairConfirmedRevision,
      comparison: { ...comparison, head: record.repairObservedHead ?? head },
      publishedHead: head,
      retired: record.repairRetired,
      recheckAt: record.repairRecheckAt,
    });
  }
  return sources;
}

function repairPublications(plan: readonly ActionRecord[]) {
  const sources = publishedRepairSources(plan);
  for (const record of plan) {
    const { action } = record;
    if (action.kind !== 'ci-repair' || record.state !== 'failed') continue;
    const advancedFailure = verifiedAdvancedFailureOnHead(record, record.failedHead);
    if (!advancedFailure) continue;
    const source = sources.get(action.dependsOn[0]);
    if (
      source?.comparison.head === action.head &&
      (source.observedRevision === undefined ||
        (advancedFailure.observedRevision ?? 0) > source.observedRevision)
    ) {
      source.comparison = { ...source.comparison, head: advancedFailure.head };
      source.advancedRevision = advancedFailure.observedRevision;
    }
  }
  return sources;
}

function repairSources(plan: readonly ActionRecord[]) {
  const latest = new Map<number, RepairSource>();
  for (const source of repairPublications(plan).values()) {
    const previous = latest.get(source.comparison.pr);
    const priority = source.observedRevision ?? source.revision;
    if (!previous || (previous.observedRevision ?? previous.revision) <= priority)
      latest.set(source.comparison.pr, source);
  }
  return latest;
}

function comparisonRevision(source: RepairSource) {
  return Math.max(
    source.revision,
    source.observedRevision ?? 0,
    source.advancedRevision ?? 0,
    source.confirmedRevision ?? 0
  );
}

export function currentCiRepairComparisons(
  plan: readonly ActionRecord[]
): readonly CiRepairComparisonEvidence[] {
  return [...repairSources(plan).values()].map((source) => {
    const { pr, url, branch, head, target } = source.comparison;
    return {
      pr,
      url,
      branch,
      head,
      target,
      revision: comparisonRevision(source),
      retired: source.retired,
    };
  });
}

function knownRepairSource(
  plan: readonly ActionRecord[],
  observation: Omit<ObservedCiFailure, 'checks'>
) {
  const { pr, url, branch, target, head } = observation;
  let latest: RepairSource | undefined;
  for (const candidate of repairPublications(plan).values()) {
    const { comparison, revision } = candidate;
    if (
      comparison.pr === pr &&
      comparison.url === url &&
      comparison.branch === branch &&
      comparison.target === target &&
      (comparison.head === head ||
        candidate.publishedHead === head ||
        repairsFor(plan, candidate.id).some((entry) =>
          hasSettledRepairHistoryOnHead(entry, head)
        )) &&
      revision >= (latest?.revision ?? -1)
    )
      latest = { ...candidate, comparison: { ...comparison, head } };
  }
  return latest;
}

function restoreRepairSource(
  plan: readonly ActionRecord[],
  source: RepairSource,
  revision: number
) {
  return plan.map((record) =>
    record.state === 'published' && record.action.id === source.id
      ? {
          ...record,
          repairObservedRevision: revision,
          repairObservedHead: source.comparison.head,
          repairRecheckAt: undefined,
        }
      : record
  );
}

function reopenRepairSource(plan: readonly ActionRecord[], source: RepairSource) {
  if (!source.retired) return plan;
  return plan.map((record) =>
    record.state === 'published' && record.action.id === source.id
      ? { ...record, repairRetired: undefined, repairRecheckAt: undefined }
      : record
  );
}

function confirmRepairSource(
  plan: readonly ActionRecord[],
  source: RepairSource,
  revision: number
) {
  return plan.map((record) =>
    record.state === 'published' && record.action.id === source.id
      ? { ...record, repairConfirmedRevision: revision }
      : record
  );
}

const checkKey = (pr: number, head: string, name: string) => `${pr}:${head}:${name}`;

function passingRevisions(plan: readonly ActionRecord[]) {
  const passing = new Map<string, number>();
  for (const record of plan) {
    if (record.state !== 'published' || record.action.kind !== 'ci-repair') continue;
    for (const name of record.result.passingChecks ?? []) {
      const key = checkKey(record.result.pr, record.result.head, name);
      passing.set(key, Math.max(record.publishedRevision ?? 0, passing.get(key) ?? 0));
    }
  }
  return passing;
}

function uncoveredChecks(
  passing: ReadonlyMap<string, number>,
  pr: number,
  head: string,
  checks: readonly string[],
  revision: number
) {
  return checks.filter((name) => (passing.get(checkKey(pr, head, name)) ?? 0) <= revision);
}

function failuresForPublication(
  record: Extract<ActionRecord, { state: 'published' }>,
  passing: ReadonlyMap<string, number>
) {
  const { pr } = record.result;
  return (record.observedFailures ?? []).flatMap((failure) => {
    const recordedRevision = failure.observedRevision ?? 0;
    const checks = uncoveredChecks(passing, pr, failure.head, failure.checks, recordedRevision);
    return checks.length ? [{ pr, head: failure.head, checks, recordedRevision }] : [];
  });
}

export function ciFailureEvidence(plan: readonly ActionRecord[]): readonly CiFailureEvidence[] {
  return failureEvidence(plan, passingRevisions(plan));
}

function failureEvidence(plan: readonly ActionRecord[], passing: ReadonlyMap<string, number>) {
  const versions = new Map<string, number>();
  for (const record of plan)
    if (record.state === 'published') versions.set(record.action.id, record.publishedRevision ?? 0);
  return plan.flatMap((record) => {
    const { action, failingChecks, failureObservedRevision } = record;
    const evidence = record.state === 'published' ? failuresForPublication(record, passing) : [];
    if (action.kind !== 'ci-repair') return evidence;
    const revision = versions.get(action.dependsOn[0]) ?? 0;
    const pr = action.pr;
    const recordedRevision = failureObservedRevision ?? revision;
    const checks = uncoveredChecks(passing, pr, action.head, failingChecks ?? [], recordedRevision);
    if (checks.length) evidence.push({ pr, head: action.head, checks, recordedRevision });
    for (const advancedFailure of record.advancedFailures ?? []) {
      const recordedRevision = advancedFailure.observedRevision ?? revision;
      const checks = uncoveredChecks(
        passing,
        pr,
        advancedFailure.head,
        advancedFailure.checks,
        recordedRevision
      );
      if (checks.length)
        evidence.push({ pr, head: advancedFailure.head, checks, recordedRevision });
    }
    return evidence;
  });
}

function repairsFor(plan: readonly ActionRecord[], source: string) {
  return plan.filter(({ action }) => action.kind === 'ci-repair' && action.dependsOn[0] === source);
}

function latestAttempt(attempts: readonly ActionRecord[], head: string) {
  return attempts
    .filter(
      (record) =>
        record.action.kind === 'ci-repair' &&
        (record.action.head === head || hasSettledRepairHistoryOnHead(record, head))
    )
    .at(-1);
}

function activeRepair(record: ActionRecord | undefined) {
  return record?.state === 'queued' || record?.state === 'running' ? record : undefined;
}

function probeRecord(plan: readonly ActionRecord[], source: RepairSource) {
  return (
    latestAttempt(repairsFor(plan, source.id), source.comparison.head) ??
    plan.find(({ action }) => action.id === source.id)
  );
}

function newRepairAction(source: RepairSource, count: number, reason: string): CiRepairAction {
  const { pr, head } = source.comparison;
  return {
    id: `repair:${pr}:${head}:${source.revision}:${count + 1}`,
    kind: 'ci-repair',
    dependsOn: [source.id],
    reason,
    pr,
    head,
  };
}

function attemptedRepairChecks(
  attempts: readonly ActionRecord[],
  source: RepairSource,
  passing: ReadonlyMap<string, number>
) {
  const { pr, head } = source.comparison;
  return new Set(
    attempts.flatMap((record) => {
      if (
        record.state !== 'failed' ||
        record.action.kind !== 'ci-repair' ||
        record.action.pr !== pr
      )
        return [];
      const failures = repairFailureOnHead(record, head);
      if (!failures) return [];
      return uncoveredChecks(
        passing,
        pr,
        head,
        (record.attemptedChecks ?? []).filter((name) => failures.checks.includes(name)),
        failures.observedRevision ?? source.revision
      );
    })
  );
}

function recordFailure(
  plan: readonly ActionRecord[],
  source: RepairSource,
  observation: ObservedCiFailure,
  revision: number,
  ignored: readonly string[]
) {
  const { pr, head } = observation;
  const passing = passingRevisions(plan);
  const attempted = attemptedRepairChecks(plan, source, passing);
  const known = new Set(
    failureEvidence(plan, passing).flatMap((failure) =>
      failure.pr === pr && failure.head === head ? failure.checks : []
    )
  );
  const retained = [...known].filter((name) => !attempted.has(name));
  const checks = [...new Set([...observation.checks, ...retained])].filter(
    (name) => !ignored.includes(name)
  );
  const observedApplicable = observation.checks.some((name) => !ignored.includes(name));
  if (!checks.length) return { plan, record: undefined };
  const unattempted = checks.filter((name) => !attempted.has(name));
  const attempts = repairsFor(plan, source.id);
  const last = latestAttempt(attempts, head);
  const current = activeRepair(last);
  let repaired: ActionRecord;
  if (current) {
    const previous = uncoveredChecks(
      passing,
      observation.pr,
      head,
      current.failingChecks ?? [],
      current.failureObservedRevision ?? source.revision
    );
    const combined = [...new Set([...previous, ...unattempted])];
    if (combined.length === previous.length && current.ciPassProbe === undefined)
      return { plan, record: current };
    repaired = {
      ...current,
      failingChecks: combined,
      failureObservedRevision: revision,
      ciPassProbe: undefined,
    };
  } else {
    // A superseded worker can still account for an attempt on this same head.
    const unsettled = plan.some(
      (record) =>
        record.action.kind === 'ci-repair' &&
        record.action.pr === pr &&
        (activeRepair(record) || (record.state === 'failed' && record.repairSlot)) &&
        repairFailureOnHead(record, head)
    );
    if (!unattempted.length || unsettled) {
      const observed = retainPublicationFailure(
        plan,
        source,
        checks.filter((name) => !known.has(name)),
        revision,
        observedApplicable ? probeRecord(plan, source) : undefined
      );
      return {
        plan: observedApplicable ? reopenRepairSource(observed, source) : observed,
        record: undefined,
      };
    }
    repaired = {
      action: newRepairAction(
        source,
        attempts.length,
        'Applicable CI failed after a managed rebase'
      ),
      state: 'queued',
      failingChecks: unattempted,
      failureObservedRevision: revision,
    };
  }
  const updated = current
    ? plan.map((record) => (record === current ? repaired : record))
    : [...plan, repaired];
  return { plan: reopenRepairSource(updated, source), record: repaired };
}

function selectedSourceForLiveComparison(
  selected: RepairSource | undefined,
  live: NonNullable<SupersededObservation['live']>,
  url: string
): RepairSource | undefined {
  if (
    selected?.comparison.head === live.head &&
    selected.comparison.target === live.target &&
    selected.comparison.branch === live.branch &&
    selected.comparison.url === url
  )
    return selected;
  return undefined;
}

function applicableSupersededFailure(
  { live, rawFailure }: SupersededObservation,
  ignored: readonly string[]
) {
  if (!live || rawFailure?.head !== live.head) return undefined;
  const checks = rawFailure.checks.filter((name) => !ignored.includes(name));
  return checks.length ? { live, checks } : undefined;
}

function retainSupersededFailure(
  plan: readonly ActionRecord[],
  comparison: PublishedRebase,
  observation: SupersededObservation,
  revision: number,
  ignored: readonly string[]
) {
  const failure = applicableSupersededFailure(observation, ignored);
  if (!failure) return plan;
  const { live, checks } = failure;
  const { pr, url } = comparison;
  const identity = { pr, url, ...live };
  const selected = repairSources(plan).get(pr);
  const matching = selectedSourceForLiveComparison(selected, live, url);
  if (matching)
    return recordFailure(plan, matching, { ...identity, checks }, revision, ignored).plan;

  const source = knownRepairSource(plan, identity);
  if (!source) return plan;
  const witness = selected?.comparison.head === live.head ? probeRecord(plan, selected) : undefined;
  return retainPublicationFailure(plan, source, checks, revision, witness);
}

function updatedPublicationFailures(
  plan: readonly ActionRecord[],
  publication: Extract<ActionRecord, { state: 'published' }>,
  { pr, head }: Pick<PublishedRebase, 'pr' | 'head'>,
  checks: readonly string[],
  revision: number
): readonly CiFailureObservation[] | undefined {
  const history = publication.observedFailures ?? [];
  const previous = history.find((failure) => failure.head === head);
  const priorChecks = previous
    ? uncoveredChecks(
        passingRevisions(plan),
        pr,
        head,
        previous.checks,
        previous.observedRevision ?? 0
      )
    : [];
  const combined = [...new Set([...priorChecks, ...checks])];
  if (combined.length === priorChecks.length) return undefined;
  return [
    ...history.filter((failure) => failure.head !== head),
    { head, checks: combined, observedRevision: revision },
  ];
}

function retainPublicationFailure(
  plan: readonly ActionRecord[],
  source: RepairSource,
  checks: readonly string[],
  revision: number,
  witness: ActionRecord | undefined
) {
  const hasWitnessProbe = witness?.ciPassProbe !== undefined;
  if (!checks.length && !hasWitnessProbe) return plan;
  const publication = plan.find((record) => record.action.id === source.id);
  if (publication?.state !== 'published') return plan;
  const observedFailures = updatedPublicationFailures(
    plan,
    publication,
    source.comparison,
    checks,
    revision
  );
  if (!observedFailures && !hasWitnessProbe) return plan;

  // Preserve the observations even when they cannot redirect the selected comparison.
  return plan.map((record) => {
    const updated = record === witness ? { ...record, ciPassProbe: undefined } : record;
    return observedFailures && updated.state === 'published' && record === publication
      ? { ...updated, observedFailures }
      : updated;
  });
}

function publishPassingRepair(
  plan: readonly ActionRecord[],
  source: RepairSource,
  observation: PassingObservation,
  probe: number,
  publishedRevision: number,
  workerStopped = false
) {
  const { head, checks } = observation;
  const { pr } = source.comparison;
  const latest = repairSources(plan).get(pr);
  if (!sameRepairSource(latest, source)) return plan;
  const attempts = repairsFor(plan, source.id);
  const last = latestAttempt(attempts, source.comparison.head);
  if ((last ?? probeRecord(plan, source))?.ciPassProbe !== probe) return plan;
  const active = activeRepair(last);
  const failures = ciFailureEvidence(plan).flatMap((failure) =>
    failure.pr === pr && failure.head === head ? failure.checks : []
  );
  if (failures.some((name) => !checks.includes(name) && !observation.ignored?.includes(name)))
    return plan;
  if (!active) {
    if (head !== source.comparison.head) return plan;
    const unpublishedHead = head !== source.publishedHead;
    const clearedFailure = failures.some((name) => checks.includes(name));
    if (!unpublishedHead && !clearedFailure) return plan;
  }
  const publication = passingRepairPublication(
    source,
    observation,
    active,
    attempts.length,
    publishedRevision,
    workerStopped
  );
  return active
    ? plan.map((record) => (record === active ? publication : record))
    : [...plan, publication];
}

function passingRepairPublication(
  source: RepairSource,
  observation: PassingObservation,
  active: ReturnType<typeof activeRepair>,
  attemptCount: number,
  publishedRevision: number,
  workerStopped: boolean
): Extract<ActionRecord, { state: 'published' }> {
  const { head, checks } = observation;
  const { pr, url, branch, target, onto } = source.comparison;
  return {
    action:
      active?.action ??
      newRepairAction(source, attemptCount, 'Applicable CI passed after the repair worker stopped'),
    state: 'published',
    publishedRevision,
    failingChecks: active?.failingChecks,
    failureObservedRevision: active?.failureObservedRevision,
    advancedFailures: active?.advancedFailures,
    ...(active?.state === 'running' && !workerStopped && { repairSlot: true }),
    result: {
      kind: 'published-pr',
      pr,
      url,
      head,
      passingChecks: checks,
      rebase: {
        branch,
        target,
        previousTarget: target,
        previousHead: source.publishedHead,
        onto,
        previousChecks: [],
        classification: 'complex',
      },
    },
  };
}

function recordAdvancedFailure(
  plan: readonly ActionRecord[],
  action: CiRepairAction,
  failure: Pick<ObservedCiFailure, 'head' | 'checks'>,
  revision: number,
  workerVerified: boolean
) {
  const source = repairSources(plan).get(action.pr);
  if (source?.id !== action.dependsOn[0] || source.comparison.head !== action.head) return plan;
  const active = activeRepair(plan.find((record) => record.action.id === action.id));
  if (!active) return plan;
  return retainAdvancedFailure(plan, active, source, failure, revision, workerVerified);
}

function retainAdvancedFailure(
  plan: readonly ActionRecord[],
  repair: ActionRecord,
  source: RepairSource,
  { head, checks }: Pick<ObservedCiFailure, 'head' | 'checks'>,
  revision: number,
  workerVerified: boolean,
  witness?: ActionRecord
) {
  const history = repair.advancedFailures ?? [];
  const previous = history.find((entry) => entry.head === head);
  const retained = previous
    ? uncoveredChecks(
        passingRevisions(plan),
        source.comparison.pr,
        head,
        previous.checks,
        previous.observedRevision ?? source.revision
      )
    : [];
  const combined = [...new Set([...retained, ...checks])];
  const verified = workerVerified || previous?.verified === true;
  if (
    retained.length === combined.length &&
    verified === previous?.verified &&
    repair.ciPassProbe === undefined &&
    witness?.ciPassProbe === undefined
  )
    return plan;
  const evidence = { head, checks: combined, observedRevision: revision, verified };
  return plan.map((record) =>
    record === repair
      ? {
          ...record,
          advancedFailures: [...history.filter((entry) => entry.head !== head), evidence],
          ciPassProbe: undefined,
        }
      : record === witness
        ? { ...record, ciPassProbe: undefined }
        : record
  );
}

function retainChangedHeadFailure(
  plan: readonly ActionRecord[],
  source: RepairSource,
  { head, checks }: ObservedCiFailure,
  revision: number
) {
  const active = activeRepair(latestAttempt(repairsFor(plan, source.id), source.comparison.head));
  if (active?.action.kind !== 'ci-repair') return plan;
  // Keep the failure before the scheduler learns whether this head belongs to the worker.
  return retainAdvancedFailure(plan, active, source, { head, checks }, revision, false);
}

type RepairFailureScope = { source: RepairSource; verifiedAction?: string };

function matchesScopedFailureComparison(
  { pr, url, branch, target }: PublishedRebase,
  failure: ObservedCiFailure
) {
  return (
    pr === failure.pr &&
    url === failure.url &&
    branch === failure.branch &&
    target === failure.target
  );
}

function matchesFailureHead(source: RepairSource, failure: ObservedCiFailure) {
  const { pr, url, branch, head } = source.comparison;
  return (
    pr === failure.pr && url === failure.url && branch === failure.branch && head === failure.head
  );
}

function retainScopedFailure(
  plan: readonly ActionRecord[],
  selected: RepairSource | undefined,
  failure: ObservedCiFailure,
  revision: number,
  { source, verifiedAction }: RepairFailureScope
) {
  if (!matchesScopedFailureComparison(source.comparison, failure)) return plan;
  const { pr, head } = source.comparison;
  const matchingHead = selected && matchesFailureHead(selected, failure) ? selected : undefined;
  const witness = matchingHead && probeRecord(plan, matchingHead);
  if (verifiedAction && failure.head !== head) {
    const repair = plan.find(
      ({ action }) =>
        action.kind === 'ci-repair' &&
        action.id === verifiedAction &&
        action.pr === pr &&
        action.dependsOn[0] === source.id &&
        action.head === head
    );
    if (!repair) return plan;
    return retainAdvancedFailure(plan, repair, source, failure, revision, true, witness);
  }
  if (sameRepairSource(selected, source)) return undefined;
  const known = failure.head === head ? source : matchingHead;
  return known ? retainPublicationFailure(plan, known, failure.checks, revision, witness) : plan;
}

function stopRepair(
  plan: readonly ActionRecord[],
  action: CiRepairAction,
  attemptedChecks: readonly string[],
  observed: { readonly head: string; readonly checks: readonly string[] },
  revision: number,
  ignored: readonly string[]
) {
  const active = activeRepair(plan.find((record) => record.action.id === action.id));
  if (!active) return plan;
  const failedHead = verifiedAdvancedFailureOnHead(active, observed.head)?.head;
  const ended = failAction(plan, action.id, 'CI repair worker stopped').map((record) =>
    record.state === 'failed' && record.action.id === action.id
      ? {
          ...record,
          attemptedChecks,
          failedHead,
          repairSlot: undefined,
        }
      : record
  );
  const latest = repairSources(ended).get(action.pr);
  return latest?.id === action.dependsOn[0] && latest.comparison.head === observed.head
    ? recordFailure(
        ended,
        latest,
        { ...latest.comparison, checks: observed.checks },
        revision,
        ignored
      ).plan
    : ended;
}

function recordCurrentFailure(
  plan: readonly ActionRecord[],
  selected: RepairSource | undefined,
  source: RepairSource,
  observation: ObservedCiFailure,
  revision: number,
  ignored: readonly string[]
) {
  const current =
    source.id === selected?.id && source.comparison.head === selected.comparison.head
      ? plan
      : restoreRepairSource(plan, source, revision);
  if (source.comparison.head !== observation.head)
    return {
      actions: retainChangedHeadFailure(current, source, observation, revision),
      record: undefined,
      launchChecks: [],
    };

  const { plan: updated, record } = recordFailure(current, source, observation, revision, ignored);
  const actions = confirmRecordedFailure(
    plan,
    updated,
    source,
    observation.observedAfterRevision,
    revision
  );
  const attempted = record
    ? attemptedRepairChecks(plan, source, passingRevisions(plan))
    : undefined;
  const launchChecks = attempted ? observation.checks.filter((name) => !attempted.has(name)) : [];
  return { actions, record, launchChecks };
}

function confirmRecordedFailure(
  plan: readonly ActionRecord[],
  updated: readonly ActionRecord[],
  source: RepairSource,
  readAfter: number | undefined,
  revision: number
) {
  return readAfter !== undefined &&
    (source.confirmedRevision === undefined ||
      (updated !== plan && source.confirmedRevision <= readAfter))
    ? confirmRepairSource(updated, source, revision)
    : updated;
}

function applicableCiFailureChecks(
  plan: readonly ActionRecord[],
  observation: ObservedCiFailure,
  ignored: readonly string[]
) {
  const { pr, head, observedAtRevision } = observation;
  const passed = observedAtRevision === undefined ? undefined : passingRevisions(plan);
  return observation.checks.filter((name) => {
    const passedAt = passed?.get(checkKey(pr, head, name));
    return (
      !ignored.includes(name) &&
      (passedAt === undefined || observedAtRevision === undefined || passedAt <= observedAtRevision)
    );
  });
}

function sourceForCiFailure(
  plan: readonly ActionRecord[],
  selected: RepairSource | undefined,
  observation: ObservedCiFailure,
  scope: RepairFailureScope | undefined
) {
  const { url, branch, head, target } = observation;
  const source =
    scope || (selected?.comparison.head === head && selected.comparison.target === target)
      ? selected
      : (knownRepairSource(plan, observation) ?? selected);
  return source?.comparison.url === url &&
    source.comparison.branch === branch &&
    source.comparison.target === target
    ? source
    : undefined;
}

function selectionSupersedesFailure(
  selected: RepairSource | undefined,
  source: RepairSource | undefined,
  readAfter: number | undefined
) {
  return (
    selected &&
    readAfter !== undefined &&
    comparisonRevision(selected) > readAfter &&
    (selected.retired || !sameRepairSource(selected, source))
  );
}

function retainUnconfirmedFailure(
  plan: readonly ActionRecord[],
  selected: RepairSource,
  source: RepairSource | undefined,
  failure: ObservedCiFailure,
  revision: number
) {
  const matchingHead = matchesFailureHead(selected, failure) ? selected : undefined;
  const known = source?.comparison.head === failure.head ? source : matchingHead;
  if (!known) return plan;
  const witness = matchingHead && probeRecord(plan, matchingHead);
  return retainPublicationFailure(plan, known, failure.checks, revision, witness);
}

function verifyFailureAtRevision(
  store: ScheduleStore,
  revision: number,
  verifyCurrent: Effect.Effect<boolean, Unavailable>
) {
  return Effect.gen(function* () {
    const confirmed = yield* verifyCurrent.pipe(Effect.catch(() => Effect.succeed(false)));
    return (yield* store.read()).revision === revision ? confirmed : undefined;
  });
}

function withoutRepair(actions: readonly ActionRecord[]) {
  return { actions, record: undefined, launchChecks: [] };
}

type RetainCiFailureOptions = {
  scope?: RepairFailureScope;
  verifyCurrent?: Effect.Effect<boolean, Unavailable>;
};

function retainFailureAtRevision(
  store: ScheduleStore,
  state: ScheduleState,
  plan: readonly ActionRecord[],
  observation: ObservedCiFailure,
  { scope, verifyCurrent }: RetainCiFailureOptions
): Effect.Effect<ReturnType<typeof recordCurrentFailure> | undefined, Unavailable> {
  const ignored = state.ignoredCiChecks ?? [];
  const checks = applicableCiFailureChecks(plan, observation, ignored);
  if (!checks.length) return Effect.succeed(withoutRepair(plan));

  const applicable = { ...observation, checks };
  const revision = state.revision + 1;
  const selected = repairSources(plan).get(observation.pr);
  if (scope) {
    const actions = retainScopedFailure(plan, selected, applicable, revision, scope);
    if (actions) return Effect.succeed(withoutRepair(actions));
  }

  return Effect.gen(function* () {
    const source = sourceForCiFailure(plan, selected, observation, scope);
    const stale = selectionSupersedesFailure(selected, source, observation.observedAfterRevision);
    const confirmed =
      !stale && verifyCurrent && source && !sameRepairSource(selected, source)
        ? yield* verifyFailureAtRevision(store, state.revision, verifyCurrent)
        : true;
    if (confirmed === undefined) return undefined;
    if ((stale || !confirmed) && selected)
      return withoutRepair(retainUnconfirmedFailure(plan, selected, source, applicable, revision));
    if (!source) return withoutRepair(plan);
    return recordCurrentFailure(plan, selected, source, applicable, revision, ignored);
  });
}

/** Record an authoritative failure under the policy of the saved revision. */
export function retainCiFailure(
  store: ScheduleStore,
  observation: ObservedCiFailure,
  { scope, verifyCurrent }: RetainCiFailureOptions = {}
): Effect.Effect<
  {
    state: ScheduleState;
    record: ActionRecord | undefined;
    launchChecks: readonly string[];
  },
  Unavailable
> {
  return Effect.gen(function* () {
    for (;;) {
      const state = yield* store.read();
      const plan = state.actions ?? [];
      const retained = yield* retainFailureAtRevision(store, state, plan, observation, {
        scope,
        verifyCurrent,
      });
      if (!retained) continue;

      const { actions, record, launchChecks } = retained;
      if (actions === plan) return { state, record, launchChecks };
      const next = { ...state, revision: state.revision + 1, actions };
      if (yield* store.save(next)) return { state: next, record, launchChecks };
    }
  }).pipe(
    Effect.withSpan('factory.plan.retain-ci-failure', { attributes: { pr: observation.pr } })
  );
}

function sameAttempt(left: ActionRecord | undefined, right: ActionRecord | undefined) {
  return left?.action.id === right?.action.id && left?.state === right?.state;
}

function matchesDepartureWitness(
  plan: readonly ActionRecord[],
  publication: RepairSource,
  observed: DepartedObservation,
  last: ActionRecord | undefined,
  probeRevision: number | undefined
) {
  const { id, comparison } = publication;
  const selected = repairSources(plan).get(comparison.pr);
  const attempt = latestAttempt(repairsFor(plan, id), comparison.head);
  return (
    sameRepairSource(selected, publication) &&
    (observed.kind !== 'closed' || selected?.confirmedRevision === publication.confirmedRevision) &&
    sameAttempt(attempt, last) &&
    (probeRevision === undefined || probeRecord(plan, publication)?.ciPassProbe === probeRevision)
  );
}

function restoreDepartedComparison(
  current: readonly ActionRecord[],
  remaining: readonly ActionRecord[],
  publication: RepairSource,
  observed: SupersededObservation,
  revision: number,
  ignored: readonly string[]
) {
  const live = observed.live;
  if (!live) return remaining;
  const { id, comparison } = publication;
  const restored = knownRepairSource(current, {
    pr: comparison.pr,
    url: comparison.url,
    ...live,
  });
  if (!restored || (restored.id === id && restored.comparison.head === comparison.head))
    return remaining;

  const raw = observedRepairFailure(observed);
  return recordFailure(
    restoreRepairSource(remaining, restored, revision),
    restored,
    {
      ...restored.comparison,
      checks: raw?.head === live.head ? raw.checks : [],
    },
    revision,
    ignored
  ).plan;
}

function repairCandidates(sources: ReadonlyMap<number, RepairSource>, now: number) {
  const publications = [...sources.values()];
  const candidates = publications.filter((source) => !source.retired);
  const retired = publications
    .filter((source) => source.retired && (source.recheckAt ?? 0) <= now)
    .sort((left, right) => (left.recheckAt ?? 0) - (right.recheckAt ?? 0))[0];
  if (retired) candidates.push(retired);
  return candidates;
}

function selectRepairWork(
  publication: RepairSource,
  observed: RepairObservation,
  existing: ActionRecord | undefined,
  retained: Effect.Success<ReturnType<typeof retainCiFailure>> | undefined
) {
  const { head } = publication.comparison;
  const readyToRepair =
    observed.kind === 'failed' && observed.head === head && retained?.launchChecks.length
      ? retained.record
      : undefined;
  const current = readyToRepair ?? existing;
  if (current?.action.kind !== 'ci-repair') return undefined;
  if (
    !readyToRepair &&
    current.state === 'queued' &&
    (observed.kind !== 'failed' || observed.head === head)
  )
    return undefined;
  return { action: current.action, state: current.state, allowLaunch: readyToRepair !== undefined };
}

export function reconcileCiRepairs(
  store: ScheduleStore,
  runner: Pick<
    ActionRunner,
    'observeRepair' | 'runRepair' | 'finishedRepairChecks' | 'releaseRepair'
  >,
  status: () => Effect.Effect<ScheduleStatus, Unavailable>,
  hasCapacity: (snapshot: ScheduleStatus) => boolean,
  now: number
) {
  const replace = (
    id: string,
    update: (
      plan: readonly ActionRecord[],
      revision: number,
      controlsRevision: number,
      ignoredChecks: readonly string[]
    ) => readonly ActionRecord[],
    whilePaused = false
  ) =>
    Effect.gen(function* () {
      for (;;) {
        const state = yield* store.read();
        if (state.paused && !whilePaused) return undefined;
        const plan = state.actions ?? [];
        const revision = state.revision + 1;
        const controlsRevision = state.controlsRevision ?? 0;
        const next = update(plan, revision, controlsRevision, state.ignoredCiChecks ?? []);
        if (next === plan) return undefined;
        if (yield* store.save({ ...state, revision, actions: next }))
          return { revision, controlsRevision };
      }
    }).pipe(Effect.withSpan('factory.plan.update-ci-repair', { attributes: { id } }));
  const beginPassProbe = (source: RepairSource, attempt: ActionRecord) =>
    replace(attempt.action.id, (plan, ciPassProbe) => {
      const current = repairSources(plan).get(source.comparison.pr);
      if (!sameRepairSource(current, source)) return plan;
      const last = probeRecord(plan, source);
      if (!sameAttempt(last, attempt)) return plan;
      return plan.map((record) => (record === last ? { ...record, ciPassProbe } : record));
    });
  const acceptPass = (
    source: RepairSource,
    observation: PassingObservation,
    probe: Effect.Success<ReturnType<typeof beginPassProbe>>,
    workerStopped = false
  ) =>
    replace(source.id, (plan, revision, controlsRevision) =>
      probe?.controlsRevision === controlsRevision
        ? publishPassingRepair(plan, source, observation, probe.revision, revision, workerStopped)
        : plan
    );
  const settleWorker = (action: CiRepairAction, comparison: PublishedRebase) =>
    Effect.gen(function* () {
      const attemptedChecks = yield* runner.finishedRepairChecks(action, comparison).pipe(
        Effect.catch((error) =>
          Effect.logWarning('Repair worker capacity remains uncertain', {
            id: action.id,
            operation: error.operation,
          }).pipe(Effect.as(undefined))
        )
      );
      if (attemptedChecks === undefined) return;
      const saved = yield* replace(action.id, (current) => {
        if (!current.some((entry) => entry.action.id === action.id && entry.repairSlot))
          return current;
        return current.map((entry) => {
          if (entry.action.id !== action.id || !entry.repairSlot) return entry;
          const settled = { ...entry, repairSlot: undefined };
          return settled.state === 'failed' && attemptedChecks.length
            ? { ...settled, attemptedChecks }
            : settled;
        });
      });
      if (saved) yield* runner.releaseRepair(action, comparison);
    });
  const reconcileDepartedComparison = (
    publication: RepairSource,
    observed: DepartedObservation,
    last: ActionRecord | undefined,
    active: CiRepairAction | undefined,
    probe: Effect.Success<ReturnType<typeof beginPassProbe>>
  ) =>
    Effect.gen(function* () {
      const { id: source, comparison, retired } = publication;
      const id = active?.id;
      const live = observed.kind === 'superseded' ? observed.live : undefined;
      let saved = false;
      if (live || id || (observed.kind === 'closed' && !retired))
        saved = Boolean(
          yield* replace(source, (current, revision, _, ignored) => {
            if (!matchesDepartureWitness(current, publication, observed, last, probe?.revision))
              return current;

            const remaining = id
              ? failAction(current, id, 'CI repair comparison was superseded')
              : current;
            if (observed.kind === 'superseded')
              return restoreDepartedComparison(
                current,
                remaining,
                publication,
                observed,
                revision,
                ignored
              );

            // Retirement and dependent failure must survive restart together.
            return remaining.map((record) =>
              record.state === 'published' && record.action.id === source
                ? {
                    ...record,
                    repairRetired: true,
                    repairRecheckAt: now + reopenProbeInterval,
                    repairConfirmedRevision: revision,
                  }
                : record
            );
          })
        );
      if (saved && active) yield* settleWorker(active, comparison);
      if (!saved && observed.kind === 'superseded' && observed.rawFailure)
        yield* replace(
          source,
          (records, revision, _, ignored) =>
            retainSupersededFailure(records, comparison, observed, revision, ignored),
          true
        );
    });
  const parkRepair = (action: CiRepairAction) =>
    replace(action.id, (current) =>
      current.map((record) =>
        record.state === 'running' && record.action.id === action.id
          ? { ...record, state: 'queued' }
          : record
      )
    );
  const runningRepairAttempt = (record: ActionRecord | undefined, actionId: string) =>
    record?.state === 'running' && record.action.id === actionId ? record : undefined;
  const publishOrParkStoppedRepair = (
    publication: RepairSource,
    action: CiRepairAction,
    final: RepairObservation,
    probe: Effect.Success<ReturnType<typeof beginPassProbe>>
  ) =>
    Effect.gen(function* () {
      const published =
        final.kind === 'passing' && (yield* acceptPass(publication, final, probe, true));
      if (published) yield* runner.releaseRepair(action, publication.comparison);
      else yield* parkRepair(action);
    });
  const settleStoppedRepair = (
    publication: RepairSource,
    action: CiRepairAction,
    attemptedChecks: readonly string[],
    final: RepairObservation,
    finalProbe: Effect.Success<ReturnType<typeof beginPassProbe>>
  ) =>
    Effect.gen(function* () {
      const { comparison } = publication;
      const { head } = comparison;
      const finalFailure = observedRepairFailure(final);
      if (final.kind === 'superseded') {
        if (final.live && finalFailure)
          yield* replace(
            action.id,
            (records, revision, _, ignored) =>
              retainSupersededFailure(records, comparison, final, revision, ignored),
            true
          );
        yield* parkRepair(action);
        return;
      }
      const retainFinal = (
        records: readonly ActionRecord[],
        revision: number,
        ignored: readonly string[],
        stop: boolean
      ) => {
        if (!finalFailure) return records;
        const checks = finalFailure.checks.filter((name) => !ignored.includes(name));
        if (!checks.length) return records;
        const selected = repairSources(records).get(action.pr);
        const attempt = probeRecord(records, publication);
        if (!sameRepairSource(selected, publication) || !runningRepairAttempt(attempt, action.id)) {
          if (stop) return records;
          return (
            retainScopedFailure(
              records,
              selected,
              { ...comparison, ...finalFailure, checks },
              revision,
              {
                source: publication,
                verifiedAction: workerVerifiedCi(final) ? action.id : undefined,
              }
            ) ?? records
          );
        }
        const failure = { head: finalFailure.head, checks };
        const retained =
          failure.head === head
            ? recordFailure(records, publication, { ...comparison, checks }, revision, ignored).plan
            : recordAdvancedFailure(records, action, failure, revision, workerVerifiedCi(final));
        return stop
          ? stopRepair(retained, action, attemptedChecks, failure, revision, ignored)
          : retained;
      };
      const stopAfterFinalFailure = () =>
        replace(action.id, (records, revision, controlsRevision, ignored) => {
          const attempt = probeRecord(records, publication);
          if (finalProbe?.controlsRevision !== controlsRevision) return records;
          const running = runningRepairAttempt(attempt, action.id);
          if (!running || running.ciPassProbe !== finalProbe.revision) return records;
          return retainFinal(records, revision, ignored, true);
        });
      if (final.kind === 'failed' && (yield* stopAfterFinalFailure())) {
        yield* runner.releaseRepair(action, comparison);
        return;
      }
      if (finalFailure)
        yield* replace(
          action.id,
          (records, revision, _, ignored) => retainFinal(records, revision, ignored, false),
          true
        );
      yield* publishOrParkStoppedRepair(publication, action, final, finalProbe);
    });
  const reconcileStoppedRepair = (
    publication: RepairSource,
    action: CiRepairAction,
    outcome: Extract<Effect.Success<ReturnType<ActionRunner['runRepair']>>, { kind: 'stopped' }>
  ) =>
    Effect.gen(function* () {
      const { id: source, comparison } = publication;
      const { head } = comparison;
      // A stopped worker may have pushed after the preflight read.
      const beforeFinal = yield* store.read();
      const attempt = runningRepairAttempt(
        latestAttempt(repairsFor(beforeFinal.actions ?? [], source), head),
        action.id
      );
      if (!attempt) return;
      const finalProbe = yield* beginPassProbe(publication, attempt);
      const final = yield* runner.observeRepair(comparison, action).pipe(
        Effect.catch((error) =>
          Effect.logWarning('Stopped repair needs another CI observation', {
            id: action.id,
            operation: error.operation,
          }).pipe(Effect.as(undefined))
        )
      );
      if (!final) {
        yield* parkRepair(action);
        return;
      }
      yield* settleStoppedRepair(publication, action, outcome.attemptedChecks, final, finalProbe);
    });
  const reconcileIdleComparison = (
    publication: RepairSource,
    observed: Extract<RepairObservation, { kind: 'pending' | 'passing' }>,
    knownHeadFailure: boolean,
    existing: ActionRecord | undefined,
    retainedRecord: ActionRecord | undefined
  ) =>
    Effect.gen(function* () {
      const { id: source, comparison, retired } = publication;
      const { head } = comparison;
      const reopened =
        retired &&
        ((observed.kind === 'pending' && observed.comparisonOpen) ||
          (observed.kind === 'passing' && observed.head === head));
      if (reopened || (knownHeadFailure && !retired && !existing && !retainedRecord))
        yield* replace(source, (records, revision, _, ignored) => {
          if (!sameRepairSource(repairSources(records).get(comparison.pr), publication))
            return records;
          const updated =
            knownHeadFailure && !activeRepair(latestAttempt(repairsFor(records, source), head))
              ? recordFailure(
                  records,
                  publication,
                  { ...comparison, checks: [] },
                  revision,
                  ignored
                ).plan
              : records;
          return reopened
            ? confirmRepairSource(reopenRepairSource(updated, publication), publication, revision)
            : updated;
        });
    });
  const retainSupersededObservation = (
    id: string,
    comparison: PublishedRebase,
    observed: SupersededObservation
  ) =>
    replace(
      id,
      (records, revision, _, ignored) =>
        retainSupersededFailure(records, comparison, observed, revision, ignored),
      true
    );

  const confirmRepairDeparture = (action: CiRepairAction, comparison: PublishedRebase) =>
    Effect.gen(function* () {
      // A restored comparison was selected by observation. Confirm the old one before ending it.
      const old = yield* runner
        .observeRepair(comparison, action)
        .pipe(Effect.catch(() => Effect.succeed({ kind: 'pending' } as const)));
      if (old.kind === 'superseded' && old.rawFailure)
        yield* retainSupersededObservation(action.id, comparison, old);
      return old.kind === 'superseded' || old.kind === 'closed';
    });

  const reconcileSupersededRepair = (
    plan: readonly ActionRecord[],
    sources: ReadonlyMap<number, RepairSource>,
    record: ActionRecord
  ) => {
    const action = record.action;
    if (action.kind !== 'ci-repair' || !activeRepair(record)) return Effect.void;
    const latest = sources.get(action.pr);
    const current = latest?.id === action.dependsOn[0] && latest.comparison.head === action.head;
    if (current && !latest.retired) return Effect.void;
    const comparison = repairComparison(plan, action);
    return Effect.gen(function* () {
      if (latest?.observedRevision !== undefined && !current && comparison) {
        if (!(yield* confirmRepairDeparture(action, comparison))) return;
      }
      const failed = yield* replace(action.id, (current) => {
        const selected = repairSources(current).get(action.pr);
        if (!sameRepairSource(selected, latest)) return current;
        const attempt = current.find((entry) => entry.action.id === action.id);
        if (
          attempt?.state !== record.state ||
          attempt.failureObservedRevision !== record.failureObservedRevision ||
          attempt.advancedFailures?.at(-1)?.observedRevision !==
            record.advancedFailures?.at(-1)?.observedRevision
        )
          return current;
        return failAction(current, action.id, 'CI repair was superseded by a later publication');
      });
      if (failed && comparison) yield* settleWorker(action, comparison);
    });
  };

  const reserveRepairCapacity = (action: CiRepairAction) =>
    Effect.gen(function* () {
      for (;;) {
        const snapshot = yield* status();
        if (snapshot.state.paused || !hasCapacity(snapshot)) return false;
        const actions = snapshot.state.actions ?? [];
        if (
          actions.some(
            (entry) =>
              entry.repairSlot && entry.action.kind === 'ci-repair' && entry.action.pr === action.pr
          )
        )
          return false;
        if (!actions.some((record) => record.action.id === action.id && record.state === 'queued'))
          return false;
        if (
          yield* store.save({
            ...snapshot.state,
            revision: snapshot.state.revision + 1,
            actions: actions.map((record) =>
              record.action.id === action.id ? { ...record, action, state: 'running' } : record
            ),
          })
        )
          return true;
      }
    });

  const scheduleRetiredRecheck = (source: string) =>
    replace(source, (current) =>
      current.some(
        (record) =>
          record.action.id === source && record.state === 'published' && record.repairRetired
      )
        ? current.map((record) =>
            record.state === 'published' && record.action.id === source
              ? { ...record, repairRecheckAt: now + reopenProbeInterval }
              : record
          )
        : current
    );

  const observeComparison = (
    plan: readonly ActionRecord[],
    publication: RepairSource,
    knownFailures: readonly CiFailureEvidence[]
  ) =>
    Effect.gen(function* () {
      const { id: source, comparison } = publication;
      const { head } = comparison;
      const last = latestAttempt(repairsFor(plan, source), head);
      const existing = activeRepair(last);
      const active = existing?.action.kind === 'ci-repair' ? existing.action : undefined;
      const knownHeadFailure = knownFailures.some(
        (failure) => failure.pr === comparison.pr && failure.head === head
      );
      const verifyKnownHeadPass = head !== publication.publishedHead || knownHeadFailure;
      const witness = last ?? (verifyKnownHeadPass ? probeRecord(plan, publication) : undefined);
      const probe =
        witness && (active || verifyKnownHeadPass)
          ? yield* beginPassProbe(publication, witness)
          : undefined;
      const observed = yield* runner.observeRepair(comparison, active, verifyKnownHeadPass);
      return { observed, last, existing, active, probe, knownHeadFailure };
    });

  const retainObservedFailure = (
    publication: RepairSource,
    observation: RepairObservation,
    failure: Pick<ObservedCiFailure, 'head' | 'checks'>,
    actionId?: string
  ) =>
    retainCiFailure(
      store,
      { ...publication.comparison, ...failure },
      {
        scope: {
          source: publication,
          verifiedAction: workerVerifiedCi(observation) ? actionId : undefined,
        },
      }
    );

  const retainWorkerFailure = (
    publication: RepairSource,
    action: CiRepairAction,
    observation: RepairObservation
  ) => {
    const raw = observedRepairFailure(observation);
    if (!raw) return Effect.succeed([]);
    if (observation.kind === 'superseded')
      return retainSupersededObservation(action.id, publication.comparison, observation).pipe(
        Effect.as([])
      );
    return Effect.map(
      retainObservedFailure(publication, observation, raw, action.id),
      ({ record, launchChecks }) =>
        record?.state === 'running' && record.action.id === action.id ? launchChecks : []
    );
  };

  const reconcileObservedPassOrIdle = (
    publication: RepairSource,
    {
      observed,
      active,
      existing,
      probe,
      knownHeadFailure,
    }: Effect.Success<ReturnType<typeof observeComparison>>,
    retainedRecord: ActionRecord | undefined
  ) =>
    Effect.gen(function* () {
      if (observed.kind === 'passing') {
        const saved = yield* acceptPass(publication, observed, probe);
        if (saved && active && existing?.state === 'queued')
          yield* runner.releaseRepair(active, publication.comparison);
        if (saved) return true;
      }
      if (
        (observed.kind === 'pending' || observed.kind === 'passing') &&
        existing?.state !== 'running'
      ) {
        yield* reconcileIdleComparison(
          publication,
          observed,
          knownHeadFailure,
          existing,
          retainedRecord
        );
        return true;
      }
      return false;
    });

  const dispatchRepair = (
    plan: readonly ActionRecord[],
    publication: RepairSource,
    work: NonNullable<ReturnType<typeof selectRepairWork>>
  ) =>
    Effect.gen(function* () {
      const { action, state, allowLaunch } = work;
      if (state !== 'running' && !(yield* reserveRepairCapacity(action))) return;
      const outcome = yield* runner.runRepair(action, plan, {
        allowLaunch,
        retainFailures: (observation) => retainWorkerFailure(publication, action, observation),
        authorizeLaunch: (checks) =>
          Effect.map(store.read(), (state) => {
            const records = state.actions ?? [];
            const ignored = state.ignoredCiChecks ?? [];
            return (
              !state.paused &&
              checks.every((name) => !ignored.includes(name)) &&
              sameRepairSource(repairSources(records).get(action.pr), publication) &&
              records.some((record) => record.state === 'running' && record.action.id === action.id)
            );
          }),
      });
      if (outcome === 'parked') yield* parkRepair(action);
      if (typeof outcome === 'object') yield* reconcileStoppedRepair(publication, action, outcome);
    });

  const reconcileComparison = (
    plan: readonly ActionRecord[],
    publication: RepairSource,
    knownFailures: readonly CiFailureEvidence[]
  ) =>
    Effect.gen(function* () {
      if (publication.retired && !(yield* scheduleRetiredRecheck(publication.id))) return;
      const observation = yield* observeComparison(plan, publication, knownFailures);
      const { observed, last, existing, active, probe } = observation;
      if (observed.kind === 'superseded' || observed.kind === 'closed') {
        yield* reconcileDepartedComparison(publication, observed, last, active, probe);
        return;
      }
      const failure = observedRepairFailure(observed);
      const retained = failure
        ? yield* retainObservedFailure(publication, observed, failure, active?.id)
        : undefined;
      if (yield* reconcileObservedPassOrIdle(publication, observation, retained?.record)) return;

      const work = selectRepairWork(publication, observed, existing, retained);
      if (work) yield* dispatchRepair(plan, publication, work);
    });

  return Effect.gen(function* () {
    const state = yield* store.read();
    if (state.paused) return;
    const plan = state.actions ?? [];
    const sources = repairSources(plan);
    const knownFailures = ciFailureEvidence(plan);
    const candidates = repairCandidates(sources, now);
    for (const record of plan) {
      const { action } = record;
      if (action.kind !== 'ci-repair' || !record.repairSlot) continue;
      const comparison = repairComparison(plan, action);
      if (comparison) yield* settleWorker(action, comparison);
    }
    // An in-flight repair can be superseded by a later rebase. Reconcile it independently.
    for (const record of plan) yield* reconcileSupersededRepair(plan, sources, record);
    yield* Effect.forEach(
      candidates,
      (publication) =>
        reconcileComparison(plan, publication, knownFailures).pipe(
          Effect.catch((error) =>
            Effect.logWarning('CI repair outcome remains uncertain', {
              pr: publication.comparison.pr,
              operation: error.operation,
            })
          )
        ),
      { concurrency: 4, discard: true }
    );
  });
}
