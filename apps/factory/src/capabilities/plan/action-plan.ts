import type {
  ActionRecord,
  CiRepairAction,
  PlanAction,
  ImplementationAction,
  ConcreteImplementationBase,
  PublishedActionResult,
  PullInput,
  RebaseAction,
} from './action-contract.js';
import { comparisonChanged, matchesRebasedPull, validBranchName } from '../rebase/index.js';
import type { Status } from '../job/index.js';
import type { PlanningInput, Proposal } from './contract.js';

export const unchangedRebaseBaseReason = 'Implementation base requires a changed rebase comparison';

export function hasRebaseInputs(input: PlanningInput) {
  return (
    !!input.availableCode?.length ||
    input.issues.some((issue) =>
      issue.metadata?.pullRequests.some((pull) => pull.state === 'OPEN')
    ) ||
    input.actionPlan?.some((record) => record.state !== 'failed')
  );
}

export function validateAdditions(proposal: Proposal, input: PlanningInput): string | undefined {
  const additions = proposal.additions ?? [];
  if (proposal.selected.length) return 'Propose explicit actions with an empty selected list';
  if (additions.length > 1000) return 'Too many action additions';

  const records = input.actionPlan ?? [];
  const active = records.filter((record) => record.state !== 'failed');
  const inputError = validateActionInputs(additions, records, active, input);
  if (inputError) return inputError;

  const evidence = indexActionEvidence(active, additions, input);
  return (
    validateActionDependencies(additions, evidence.graph) ??
    validateImplementationSources(additions, evidence)
  );
}

type ProposedActions = NonNullable<Proposal['additions']>;

function validateActionInputs(
  additions: ProposedActions,
  records: readonly ActionRecord[],
  active: readonly ActionRecord[],
  input: PlanningInput
) {
  const ids = new Set(records.map(({ action }) => action.id));
  const owned = new Set([
    ...active
      .map(({ action }) => action)
      .filter(isImplementation)
      .map(({ issue }) => issue),
    ...(input.admissions ?? []),
  ]);
  for (const action of additions) {
    const headerError = validateActionHeader(action, ids);
    if (headerError) return headerError;
    if (action.kind === 'implement') {
      const error = validateImplementationInput(action, owned, input);
      if (error) return error;
      owned.add(action.issue);
    } else {
      if (!validRebaseInput(action, input)) return 'Unknown or invalid rebase input';
    }
    ids.add(action.id);
  }
  return undefined;
}

function validateActionHeader(action: PlanAction, ids: ReadonlySet<string>) {
  if (action.kind !== 'implement' && action.kind !== 'rebase')
    return 'Factory does not authorize that action type';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(action.id) || ids.has(action.id))
    return 'Invalid or duplicate action ID';
  if (!action.reason.trim() || action.reason.length > 16000) return 'Missing or invalid rationale';
  return undefined;
}

function validateImplementationInput(
  action: ImplementationAction,
  owned: ReadonlySet<number>,
  input: PlanningInput
) {
  if (!Number.isSafeInteger(action.issue) || action.issue < 1 || owned.has(action.issue))
    return 'Invalid or already owned implementation issue';
  return validBase(action, input) ? undefined : 'Unknown or ineligible implementation base';
}

function validRebaseInput(action: RebaseAction, input: PlanningInput) {
  if (!validPull(action.topic, action.dependsOn, input)) return false;
  return action.destination.kind === 'branch'
    ? validBranchName(action.destination.branch)
    : validPull(action.destination, action.dependsOn, input);
}

function indexActionEvidence(
  active: readonly ActionRecord[],
  additions: ProposedActions,
  input: PlanningInput
) {
  const graph = new Map(
    [...active.map(({ action }) => action), ...additions].map((a) => [a.id, a])
  );
  const published = new Map<string, PublishedActionResult>();
  const linkedPulls = [...(input.publicationSources ?? []), ...(input.availableCode ?? [])];
  for (const record of active) {
    if (record.state !== 'published') continue;
    published.set(record.action.id, record.result);
    if (isImplementation(record.action))
      linkedPulls.push({ issue: record.action.issue, pr: record.result.pr });
  }
  const pullsByIssue = new Map<number, Set<number>>();
  for (const { issue, pr } of linkedPulls) {
    const pulls = pullsByIssue.get(issue) ?? new Set<number>();
    pulls.add(pr);
    pullsByIssue.set(issue, pulls);
  }
  const unfinished = new Map<number, string>();
  for (const action of graph.values()) {
    if (isImplementation(action) && !published.has(action.id))
      unfinished.set(action.issue, action.id);
  }
  return { graph, published, pullsByIssue, unfinished };
}

type ActionEvidence = ReturnType<typeof indexActionEvidence>;

function validateActionDependencies(additions: ProposedActions, graph: ActionEvidence['graph']) {
  for (const action of additions) {
    if (new Set(action.dependsOn).size !== action.dependsOn.length)
      return 'Duplicate action dependency';
    if (action.dependsOn.some((id) => !graph.has(id))) return 'Unknown action dependency';
  }
  if (cyclic(graph)) return 'Cyclic action dependencies';
  return undefined;
}

function validateImplementationSources(additions: ProposedActions, evidence: ActionEvidence) {
  for (const action of additions) {
    if (action.kind !== 'implement') continue;
    if (action.dependsOn.some((id) => evidence.graph.get(id)?.kind === 'implement'))
      return 'Direct implementation dependencies are forbidden';
    if (action.base.kind !== 'action') continue;
    const error = validateActionBase(action, action.base, evidence);
    if (error) return error;
  }
  return undefined;
}

function validateActionBase(
  action: ImplementationAction,
  { id, issue }: Extract<ImplementationAction['base'], { kind: 'action' }>,
  evidence: ActionEvidence
) {
  const { graph, published } = evidence;
  const producer = owningRebase(graph, id);
  if (!action.dependsOn.includes(id) || !producer)
    return 'An implementation action base must reference a rebase, conflict resolution or CI repair dependency';
  const result = published.get(id);
  if (result && !changedRebase(result) && graph.get(id)?.kind !== 'ci-repair')
    return unchangedRebaseBaseReason;
  const topic = originalTopic(producer.topic, graph);
  return (
    topicAuthorityError(topic, issue, evidence) ?? includedSourceError(action, producer, evidence)
  );
}

function topicAuthorityError(
  topic: PullInput,
  issue: number,
  { graph, pullsByIssue }: ActionEvidence
) {
  if (topic.kind === 'action') {
    const owner = graph.get(topic.id);
    if (owner?.kind !== 'implement') return 'Unknown implementation base topic';
    if (owner.issue !== issue) return 'Implementation base names the wrong topic issue';
  }
  if (topic.kind === 'pr') {
    const pulls = pullsByIssue.get(issue);
    if (pulls?.size !== 1 || !pulls.has(topic.pr))
      return 'Implementation base names the wrong topic issue';
  }
  return undefined;
}

function includedSourceError(
  action: ImplementationAction,
  producer: RebaseAction,
  { graph, unfinished, pullsByIssue }: ActionEvidence
) {
  const included = includedIssues(action);
  if (included.some((issue) => !unfinished.has(issue) && pullsByIssue.get(issue)?.size !== 1))
    return 'Included issue lacks a publication or action predecessor';
  const required = included.flatMap((issue) => {
    const implementation = unfinished.get(issue);
    return implementation ? [implementation] : [];
  });
  if (required.length) {
    const suppliers = supplyingImplementations(producer, graph);
    if (required.some((implementation) => !suppliers.has(implementation)))
      return 'Unfinished included implementation is missing from rebase dependencies';
  }
  return undefined;
}

export const isImplementation = (action: PlanAction): action is ImplementationAction =>
  action.kind === 'implement';

export function dependenciesPublished(action: PlanAction, published: ReadonlySet<string>) {
  return action.dependsOn.every((id) => published.has(id));
}

export function conflictActionId(rebase: string) {
  return `conflict:${rebase}`;
}

function owningRebase(graph: ReadonlyMap<string, PlanAction>, id: string) {
  let producer = graph.get(id);
  while (producer?.kind === 'ci-repair') producer = graph.get(producer.dependsOn[0]);
  const owner = producer?.kind === 'conflict-resolution' ? graph.get(producer.rebase) : producer;
  return owner?.kind === 'rebase' ? owner : undefined;
}

function originalTopic(topic: PullInput, graph: ReadonlyMap<string, PlanAction>): PullInput {
  while (topic.kind === 'action') {
    const owner = owningRebase(graph, topic.id);
    if (!owner) break;
    topic = owner.topic;
  }
  return topic;
}

function supplyingImplementations(producer: RebaseAction, graph: ReadonlyMap<string, PlanAction>) {
  const suppliers = new Set<string>();
  let rebase = producer;
  for (;;) {
    // Replaying the topic can discard its prior destination. Only the original
    // topic implementation and the new destination supply code.
    const topic = originalTopic(rebase.topic, graph);
    if (topic.kind === 'action') suppliers.add(topic.id);
    if (rebase.destination.kind !== 'action') return suppliers;
    const destinationRebase = owningRebase(graph, rebase.destination.id);
    if (destinationRebase) {
      rebase = destinationRebase;
      continue;
    }
    const destination = graph.get(rebase.destination.id);
    if (destination?.kind !== 'implement') return suppliers;
    suppliers.add(destination.id);
    // The destination keeps the history the implementation was based on.
    if (destination.base.kind !== 'action') return suppliers;
    const base = owningRebase(graph, destination.base.id);
    if (!base) return suppliers;
    rebase = base;
  }
}

function validPull(reference: PullInput, dependsOn: readonly string[], input: PlanningInput) {
  if (reference.kind === 'action') return dependsOn.includes(reference.id);
  return (
    Number.isSafeInteger(reference.pr) &&
    reference.pr > 0 &&
    /^[a-f0-9]{40}$/.test(reference.head) &&
    (input.issues.some((issue) =>
      issue.metadata?.pullRequests?.some(
        (pull) => pull.number === reference.pr && pull.state === 'OPEN'
      )
    ) ||
      input.availableCode?.some(
        ({ pr, commit }) => pr === reference.pr && commit === reference.head
      ) ||
      input.actionPlan?.some(
        ({ state, ...record }) =>
          state === 'published' &&
          'result' in record &&
          record.result.pr === reference.pr &&
          record.result.head === reference.head
      ))
  );
}

function validBase(action: ImplementationAction, input: PlanningInput) {
  const { base } = action;
  if (base.kind === 'main') return true;
  const included = includedIssues(action);
  if (
    included.length > 100 ||
    included.some((issue) => !Number.isSafeInteger(issue) || issue < 1) ||
    included.includes(action.issue) ||
    new Set(included).size !== included.length
  )
    return false;
  if (base.kind === 'action') return true;
  return (
    included.every((issue) => input.availableCode?.some((code) => code.issue === issue)) &&
    /^[a-f0-9]{40}$/.test(base.head) &&
    input.availableCode?.some(
      (code) => code.issue === base.issue && code.pr === base.pr && code.commit === base.head
    )
  );
}

function cyclic(graph: ReadonlyMap<string, PlanAction>) {
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const visit = (id: string): boolean => {
    if (visited.has(id)) return false;
    if (visiting.has(id)) return true;
    visiting.add(id);
    if (graph.get(id)?.dependsOn.some(visit)) return true;
    visiting.delete(id);
    visited.add(id);
    return false;
  };
  return [...graph.keys()].some(visit);
}

export function failAction(
  plan: readonly ActionRecord[],
  id: string,
  reason: string
): readonly ActionRecord[] {
  const failed = new Set([id]);
  const dependents = new Map<string, string[]>();
  for (const { action } of plan) {
    // A resolution is owned by the rebase even while the rebase is running.
    const sources = action.kind === 'conflict-resolution' ? [action.rebase] : action.dependsOn;
    for (const dependency of sources) {
      const current = dependents.get(dependency) ?? [];
      current.push(action.id);
      dependents.set(dependency, current);
    }
  }
  for (const failure of failed) {
    for (const dependent of dependents.get(failure) ?? []) failed.add(dependent);
  }
  return plan.map((record) =>
    record.state !== 'published' && record.state !== 'failed' && failed.has(record.action.id)
      ? {
          action: record.action,
          ...(record.failingChecks && {
            failingChecks: record.failingChecks,
            failureObservedRevision: record.failureObservedRevision,
          }),
          ...(record.advancedFailures && { advancedFailures: record.advancedFailures }),
          ...(record.action.kind === 'ci-repair' && { repairSlot: true }),
          state: 'failed',
          reason: record.action.id === id ? reason : `Dependency ${id} failed`,
        }
      : record
  );
}

export const includedIssues = (action: ImplementationAction): readonly number[] =>
  action.base.kind === 'main' ? [] : [action.base.issue, ...(action.base.includes ?? [])];

export function matchesImplementationBase(
  expected: ConcreteImplementationBase,
  prerequisite: { base: string; prBase: string; pullRequest?: number },
  main: string
) {
  return expected.kind === 'main'
    ? prerequisite.base === main && prerequisite.prBase === 'main'
    : prerequisite.base === expected.head &&
        prerequisite.pullRequest === expected.pr &&
        prerequisite.prBase !== 'main';
}

export function publishedRebases(plan: readonly ActionRecord[]) {
  return plan
    .flatMap((record) => {
      if (
        record.state !== 'published' ||
        (record.action.kind !== 'rebase' && record.action.kind !== 'ci-repair')
      )
        return [];
      const result = changedRebase(record.result);
      return result ? [{ revision: record.publishedRevision ?? -1, result }] : [];
    })
    .sort((a, b) => a.revision - b.revision)
    .map(({ result }) => result);
}

export function changedRebase({ pr, url, head, rebase }: PublishedActionResult) {
  if (!rebase) return undefined;
  const comparison = { pr, url, head, ...rebase };
  return comparisonChanged(comparison) ? comparison : undefined;
}

export function repairComparison(plan: readonly ActionRecord[], action: CiRepairAction) {
  const [id] = action.dependsOn;
  const source = plan.find((entry) => entry.action.id === id);
  if (source?.state !== 'published' || !source.result.rebase || source.result.pr !== action.pr)
    return undefined;
  const { rebase, url, pr, head } = source.result;
  if (
    head !== action.head &&
    !plan.some(
      (record) =>
        (record.state === 'failed' || record.state === 'published') &&
        record.action.kind === 'ci-repair' &&
        record.action.dependsOn[0] === id &&
        record.advancedFailures?.some(({ head, verified }) => head === action.head && verified)
    )
  )
    return undefined;
  return { pr, url, head: action.head, ...rebase };
}

export function reservedRebaseBranches(plan: readonly ActionRecord[]): ReadonlySet<string> {
  const branches = new Set<string>();
  for (const record of plan) {
    if (record.state !== 'running' || record.action.kind !== 'rebase' || !record.progress) continue;
    branches.add(record.progress.comparison.branch);
    branches.add(record.progress.comparison.target);
  }
  return branches;
}

/** A passive wait for the new head's CI is compatible with independently
 * verified prerequisite eligibility. All other owning-job gates still apply. */
export function filterRebasedCiWait(
  jobs: readonly Status[],
  includedIssues: readonly number[],
  plan: readonly ActionRecord[]
) {
  const included = new Set(includedIssues);
  if (!included.size) return jobs;
  const rebases = publishedRebases(plan);
  return jobs.filter((job) => {
    if (
      job.kind !== 'job' ||
      !included.has(job.intent.issue) ||
      job.delivery?.activity !== 'waiting-for-ci'
    )
      return true;
    const pull = job.delivery.pr;
    return (
      pull?.kind !== 'found' ||
      pull.ci?.failed ||
      !rebases.some((rebase) => matchesRebasedPull(rebase, job.intent.branch, pull))
    );
  });
}
