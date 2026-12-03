import type { CleanRebase } from './contract.js';

export function rebaseLineage(
  history: readonly CleanRebase[],
  current: { pr: number; branch: string; head: string; target: string }
): readonly CleanRebase[] {
  const edges = history
    .filter(
      (rebase) =>
        rebase.pr === current.pr &&
        rebase.branch === current.branch &&
        (rebase.head !== rebase.previousHead || rebase.target !== rebase.previousTarget)
    )
    .reverse();
  const lineage: CleanRebase[] = [];
  let { head, target } = current;
  for (;;) {
    const index = edges.findIndex((rebase) => rebase.head === head && rebase.target === target);
    if (index < 0) return lineage;
    const edge = edges.splice(index, 1)[0];
    lineage.push(edge);
    head = edge.previousHead;
    target = edge.previousTarget;
  }
}
