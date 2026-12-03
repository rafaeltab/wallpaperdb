import type { CleanRebase } from './contract.js';

export function comparisonChanged({ head, previousHead, target, previousTarget }: CleanRebase) {
  return head !== previousHead || target !== previousTarget;
}

export function matchesRebasedPull(
  rebase: CleanRebase,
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
  history: readonly CleanRebase[],
  current: { pr: number; branch: string; head: string; target: string }
): readonly CleanRebase[] {
  let edges = history
    .filter(
      (rebase) =>
        rebase.pr === current.pr && rebase.branch === current.branch && comparisonChanged(rebase)
    )
    .reverse();
  const lineage: CleanRebase[] = [];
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
