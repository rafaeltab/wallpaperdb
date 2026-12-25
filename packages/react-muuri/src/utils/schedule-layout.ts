import type Muuri from 'muuri';

/** Grids waiting for a layout, and whether that layout has new items to reveal. */
const queuedGrids = new WeakMap<Muuri, boolean>();

/** Lays the grid out once before the next paint, however many changes ask for it. */
export function scheduleLayout(grid: Muuri, hasNewItems = false): void {
  const isQueued = queuedGrids.has(grid);
  queuedGrids.set(grid, hasNewItems || queuedGrids.get(grid) === true);
  if (isQueued) return;

  queueMicrotask(() => {
    const revealsItems = queuedGrids.get(grid) === true;
    queuedGrids.delete(grid);

    let isFinished = false;
    grid.layout(false, () => {
      isFinished = true;
    });
    // A layout ends only when moving items arrive, which would keep new items hidden meanwhile.
    // Repeating it skips the moving items and ends at once.
    if (revealsItems && !isFinished && grid.getItems().some((item) => item.isPositioning())) {
      grid.layout();
    }
  });
}
