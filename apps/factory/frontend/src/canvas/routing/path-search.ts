import type { Point } from './geometry.js';
import {
  blockedCells,
  buildSearchGrid,
  crowdingCosts,
  overlappingSegments,
  type SearchGrid,
  type SegmentTables,
} from './grid.js';
import type { OccupiedLines } from './occupied-lines.js';
import { PriorityQueue } from './priority-queue.js';
import type { SearchArea } from './search-area.js';

/**
 * Finds the cheapest path from `start` to `end` that turns only at right angles. Cards are
 * obstacles and used lines cannot be followed, but crossings are allowed.
 *
 * Returns grid points from `start` to `end`, or `undefined` when the area has no path.
 */
export function findGridPath(
  area: SearchArea,
  occupied: OccupiedLines,
  start: Point,
  end: Point
): Point[] | undefined {
  const grid = buildSearchGrid(area, occupied, start, end);
  const startCell = cellAt(grid, start);
  const goalCell = cellAt(grid, end);
  // The grid always contains both points unless a coordinate is NaN.
  if (startCell < 0 || goalCell < 0) return undefined;
  const moves = gridMoves(grid, overlappingSegments(grid, occupied), crowdingCosts(grid, occupied));
  return cheapestPath(grid, blockedCells(grid, area.obstacles), moves, startCell, goalCell, end);
}

/** The index of the cell at `point`, or -1 when the point is not on a grid line crossing. */
function cellAt({ xs, ys, columnCount }: SearchGrid, point: Point) {
  const column = xs.indexOf(point.x);
  const row = ys.indexOf(point.y);
  return column < 0 || row < 0 ? -1 : row * columnCount + column;
}

/**
 * The search state is a cell plus the axis of the move that reached it, encoded as
 * `cell * STATES_PER_CELL + arrival`. The arrival axis is needed to charge for turns.
 */
const STATES_PER_CELL = 3;
const HORIZONTAL = 0;
const VERTICAL = 1;
/** The arrival axis of the start state. Its first move always counts as a turn. */
const NOT_MOVED = 2;
const TURN_COST = 5;
/** Lets queue entries with rounding error in their scores count as current. */
const SCORE_TOLERANCE = 1e-6;

type Move = {
  dx: number;
  dy: number;
  axis: typeof HORIZONTAL | typeof VERTICAL;
  cellOffset: number;
  /** From a cell to the stored index of the segment this move crosses. */
  segmentOffset: number;
  /** Moving from this column (or row) would leave the grid. -1 when no column (or row) does. */
  lastColumn: number;
  lastRow: number;
  overlap: Uint8Array;
  crowding: Float64Array;
};

function gridMoves(
  { columnCount, rowCount }: SearchGrid,
  overlaps: SegmentTables<Uint8Array>,
  crowding: SegmentTables<Float64Array>
): Move[] {
  function move(dx: number, dy: number): Move {
    const axis = dy === 0 ? HORIZONTAL : VERTICAL;
    const cellOffset = dy * columnCount + dx;
    return {
      dx,
      dy,
      axis,
      cellOffset,
      // Segments are stored at their left or top cell.
      segmentOffset: Math.min(0, cellOffset),
      lastColumn: dx > 0 ? columnCount - 1 : dx < 0 ? 0 : -1,
      lastRow: dy > 0 ? rowCount - 1 : dy < 0 ? 0 : -1,
      overlap: axis === HORIZONTAL ? overlaps.horizontal : overlaps.vertical,
      crowding: axis === HORIZONTAL ? crowding.horizontal : crowding.vertical,
    };
  }
  // This order breaks ties between paths with the same cost.
  return [move(1, 0), move(-1, 0), move(0, 1), move(0, -1)];
}

/**
 * A* over (cell, arrival axis) states. A step costs its pixel length, plus a turn cost when it
 * changes axis, plus the crowding cost of the segment it uses. The estimate is the remaining
 * Manhattan distance. It never overstates the true cost, because every step costs at least its
 * pixel length.
 *
 * This loop dominates routing time, so it avoids allocations and keeps work inline. Firefox
 * slowed down measurably when the queue's sift-down or the turn cost moved into a method or a
 * lookup table.
 */
function cheapestPath(
  grid: SearchGrid,
  blocked: Uint8Array,
  moves: readonly Move[],
  startCell: number,
  goalCell: number,
  end: Point
) {
  const { xs, ys, columnCount, rowCount } = grid;
  const stateCount = columnCount * rowCount * STATES_PER_CELL;
  const costs = new Float64Array(stateCount).fill(Infinity);
  const previous = new Int32Array(stateCount).fill(-1);
  const queue = new PriorityQueue(stateCount - 1);
  const initial = startCell * STATES_PER_CELL + NOT_MOVED;
  costs[initial] = 0;
  queue.push(initial, 0);
  for (let state = queue.pop(); state !== undefined; state = queue.pop()) {
    const cell = Math.floor(state / STATES_PER_CELL);
    const column = cell % columnCount;
    const row = Math.floor(cell / columnCount);
    const arrival = state % STATES_PER_CELL;
    const cost = costs[state];
    const x = xs[column];
    const y = ys[row];
    // The state was reached more cheaply after this entry was queued.
    if (queue.poppedScore > cost + Math.abs(x - end.x) + Math.abs(y - end.y) + SCORE_TOLERANCE)
      continue;
    if (cell === goalCell) return tracePath(grid, previous, state);
    for (let index = 0; index < moves.length; index++) {
      const move = moves[index];
      const nextCell = cell + move.cellOffset;
      const segment = cell + move.segmentOffset;
      if (
        column === move.lastColumn ||
        row === move.lastRow ||
        blocked[nextCell] ||
        move.overlap[segment]
      )
        continue;
      const next = nextCell * STATES_PER_CELL + move.axis;
      // Steps never cost less than zero, so this state cannot improve on its known cost.
      if (cost >= costs[next]) continue;
      const nextX = xs[column + move.dx];
      const nextY = ys[row + move.dy];
      const nextCost =
        cost +
        Math.abs(x - nextX) +
        Math.abs(y - nextY) +
        (move.axis === arrival ? 0 : TURN_COST) +
        move.crowding[segment];
      if (nextCost >= costs[next]) continue;
      costs[next] = nextCost;
      previous[next] = state;
      queue.push(next, nextCost + Math.abs(nextX - end.x) + Math.abs(nextY - end.y));
    }
  }
  return undefined;
}

function tracePath({ xs, ys, columnCount }: SearchGrid, previous: Int32Array, final: number) {
  const path: Point[] = [];
  for (let state = final; state !== -1; state = previous[state]) {
    const cell = Math.floor(state / STATES_PER_CELL);
    path.push({ x: xs[cell % columnCount], y: ys[Math.floor(cell / columnCount)] });
  }
  return path.reverse();
}
