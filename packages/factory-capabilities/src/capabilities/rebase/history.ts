import type { PublishedRebase } from './contract.js';

export function comparisonChanged({ head, previousHead, target, previousTarget }: PublishedRebase) {
  return head !== previousHead || target !== previousTarget;
}

export function matchesRebasedPull(
  rebase: PublishedRebase,
  branch: string,
  pull: { readonly url: string; readonly commit: string; readonly base?: string }
) {
  return (
    rebase.url === pull.url &&
    rebase.head === pull.commit &&
    rebase.branch === branch &&
    rebase.target === pull.base
  );
}

export function rebaseLineage(
  history: readonly PublishedRebase[],
  current: { pr: number; branch: string; head: string; target: string }
): readonly PublishedRebase[] {
  let edges = history
    .filter(
      (rebase) =>
        rebase.pr === current.pr && rebase.branch === current.branch && comparisonChanged(rebase)
    )
    .reverse();
  const lineage: PublishedRebase[] = [];
  let { head, target } = current;
  for (;;) {
    const index = edges.findIndex((rebase) => rebase.head === head && rebase.target === target);
    if (index < 0) return lineage;
    const edge = edges[index];
    edges = edges.slice(index + 1);
    lineage.push(edge);
    head = edge.previousHead;
    target = edge.previousTarget;
  }
}

/** Evidence before the latest complex resolution cannot qualify its changed code. */
export function reusableChecks(lineage: readonly PublishedRebase[]) {
  const prior = [];
  for (const rebase of lineage) {
    if (rebase.classification === 'complex') break;
    prior.push(rebase.previousChecks);
  }
  return prior;
}
