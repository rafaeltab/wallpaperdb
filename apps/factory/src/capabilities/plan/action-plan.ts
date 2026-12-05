import type {
  ActionRecord,
  ProposedAction,
  ImplementationAction,
  ImplementationBase,
} from './action-contract.js';
import type { PlanningInput, Proposal } from './contract.js';

export function validateAdditions(proposal: Proposal, input: PlanningInput): string | undefined {
  const additions = proposal.additions ?? [];
  if (proposal.selected.length) return 'Choose either action additions or retained selections';
  if (additions.length > (input.maximumSelections ?? 0)) return 'Too many implementation actions';

  const records = input.actionPlan ?? [];
  const active = records.filter((record) => record.state !== 'failed');
  const ids = new Set(records.map(({ action }) => action.id));
  const owned = new Set([...active.map(({ action }) => action.issue), ...(input.admissions ?? [])]);
  for (const action of additions) {
    if (action.kind !== 'implement') return 'Factory does not authorize that action type';
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(action.id) || ids.has(action.id))
      return 'Invalid or duplicate action ID';
    if (!Number.isSafeInteger(action.issue) || action.issue < 1 || owned.has(action.issue))
      return 'Invalid or already owned implementation issue';
    if (!action.reason.trim() || action.reason.length > 16000)
      return 'Missing or invalid rationale';
    if (!validBase(action, input)) return 'Unknown or ineligible implementation base';
    ids.add(action.id);
    owned.add(action.issue);
  }

  const graph = new Map(
    [...active.map(({ action }) => action), ...additions].map((a) => [a.id, a])
  );
  for (const action of additions) {
    if (new Set(action.dependsOn).size !== action.dependsOn.length)
      return 'Duplicate action dependency';
    if (action.dependsOn.some((id) => !graph.has(id))) return 'Unknown action dependency';
  }
  if (cyclic(graph)) return 'Cyclic action dependencies';
  for (const action of additions) {
    if (action.dependsOn.some((id) => graph.get(id)?.kind === 'implement'))
      return 'Direct implementation dependencies are forbidden';
  }
  return undefined;
}

function validBase(action: ProposedAction, input: PlanningInput) {
  const { base } = action;
  if (base.kind === 'main') return true;
  const included = includedIssues(action);
  return (
    base.kind === 'pr' &&
    included.length <= 100 &&
    !included.includes(action.issue) &&
    new Set(included).size === included.length &&
    included.every((issue) => input.availableCode?.some((code) => code.issue === issue)) &&
    /^[a-f0-9]{40}$/.test(base.head) &&
    input.availableCode?.some(
      (code) => code.issue === base.issue && code.pr === base.pr && code.commit === base.head
    )
  );
}

function cyclic(graph: ReadonlyMap<string, ProposedAction>) {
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
    for (const dependency of action.dependsOn) {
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
          state: 'failed',
          reason: record.action.id === id ? reason : `Dependency ${id} failed`,
        }
      : record
  );
}

export const includedIssues = (action: ImplementationAction): readonly number[] =>
  action.base.kind === 'pr' ? [action.base.issue, ...(action.base.includes ?? [])] : [];

export function matchesImplementationBase(
  expected: ImplementationBase,
  prerequisite: { base: string; prBase: string; pullRequest?: number },
  main: string
) {
  return expected.kind === 'main'
    ? prerequisite.base === main && prerequisite.prBase === 'main'
    : prerequisite.base === expected.head &&
        prerequisite.pullRequest === expected.pr &&
        prerequisite.prBase !== 'main';
}
