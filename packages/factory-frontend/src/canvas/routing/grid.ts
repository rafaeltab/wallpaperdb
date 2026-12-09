import type { Box, Point } from './geometry.js';
import { type OccupiedLine, type OccupiedLines, type Range, spansFrom } from './occupied-lines.js';
import type { SearchArea } from './search-area.js';

/**
 * A compressed grid over a search area. Only coordinates where a route might need to turn become
 * grid lines, so long empty stretches take a single step. Step costs still use real pixel
 * distances, so long detours stay expensive.
 *
 * Cell `column, row` has index `row * columnCount + column`.
 */
export type SearchGrid = {
  xs: number[];
  ys: number[];
  columnCount: number;
  rowCount: number;
};

/** Spacing of the grid lines placed just outside each obstacle. */
const OBSTACLE_LANE = 4;
/** Lanes beside an occupied line, closest first. */
const NEAR_LANE = 8;
const FAR_LANE = 14;
/** Occupied runs at least this long get both lanes on each side, and cause crowding costs. */
export const LONG_RUN = 48;
/** Gaps in this size range get an extra grid line through their middle. */
const MIDPOINT_GAP = { min: 8, max: 160 };

export function buildSearchGrid(
  { bounds, obstacles }: SearchArea,
  occupied: OccupiedLines,
  start: Point,
  end: Point
): SearchGrid {
  const xs = new Set([bounds.left, bounds.right, start.x, end.x]);
  const ys = new Set([bounds.top, bounds.bottom, start.y, end.y]);
  for (const obstacle of obstacles) {
    const { left, top, right, bottom } = obstacle;
    for (const x of [left - OBSTACLE_LANE, left, right, right + OBSTACLE_LANE])
      if (x >= bounds.left && x <= bounds.right) xs.add(x);
    for (const y of [top - OBSTACLE_LANE, top, bottom, bottom + OBSTACLE_LANE])
      if (y >= bounds.top && y <= bounds.bottom) ys.add(y);
  }
  for (const line of occupied) addLanesBeside(line, bounds, line.horizontal ? ys : xs);
  addGapMidpoints(xs);
  addGapMidpoints(ys);
  const sortedXs = [...xs].sort((a, b) => a - b);
  const sortedYs = [...ys].sort((a, b) => a - b);
  return { xs: sortedXs, ys: sortedYs, columnCount: sortedXs.length, rowCount: sortedYs.length };
}

/** Adds lanes parallel to a used line, so a route can run beside it. Crossings stay possible. */
function addLanesBeside(line: OccupiedLine, bounds: Box, lanes: Set<number>) {
  const { low, high, alongLow, alongHigh } = spansFrom(line, bounds);
  if (line.axis < low - NEAR_LANE || line.axis > high + NEAR_LANE) return;
  if (!line.ranges.some((range) => range.max >= alongLow && range.min <= alongHigh)) return;
  const offsets = line.ranges.some((range) => range.max - range.min >= LONG_RUN)
    ? [-FAR_LANE, -NEAR_LANE, NEAR_LANE, FAR_LANE]
    : [-NEAR_LANE, NEAR_LANE];
  for (const offset of offsets) {
    const lane = line.axis + offset;
    if (lane >= low && lane <= high) lanes.add(lane);
  }
}

/** Splits mid-sized gaps, so a route can pass between two lines that are both already used. */
function addGapMidpoints(lines: Set<number>) {
  const sorted = [...lines].sort((a, b) => a - b);
  for (let i = 1; i < sorted.length; i++) {
    const gap = sorted[i] - sorted[i - 1];
    if (gap >= MIDPOINT_GAP.min && gap <= MIDPOINT_GAP.max)
      lines.add((sorted[i] + sorted[i - 1]) / 2);
  }
}

/** Cells inside an obstacle, including cells on its edges. */
export function blockedCells(grid: SearchGrid, obstacles: readonly Box[]) {
  const { xs, ys, columnCount, rowCount } = grid;
  const blocked = new Uint8Array(columnCount * rowCount);
  for (const { left, top, right, bottom } of obstacles) {
    const firstColumn = lowerBound(xs, left);
    const rightColumn = lowerBound(xs, right);
    const endColumn =
      rightColumn < columnCount && xs[rightColumn] === right ? rightColumn + 1 : rightColumn;
    for (let row = lowerBound(ys, top); row < rowCount && ys[row] <= bottom; row++)
      blocked.fill(1, row * columnCount + firstColumn, row * columnCount + endColumn);
  }
  return blocked;
}

/**
 * Per-axis tables over grid segments. A segment is stored at the index of its left or top cell.
 */
export type SegmentTables<T> = { horizontal: T; vertical: T };

/** Distances below this count as lying on the line. */
const ON_LINE = 1e-6;

/** Lines this close to a used line pay a crowding cost for running beside it. */
export const CROWDING_REACH = 14;
const CROWDING_STRENGTH = 3;
/** Crowding cost per pixel is capped as if the used run were at most this long. */
const CROWDING_RUN_CAP = 80;

/**
 * Extra cost for running alongside a long used line. A route keeps some space from parallel runs
 * when it can, but crossing a line and short fans near a port cost nothing extra.
 */
export function crowdingCosts(
  grid: SearchGrid,
  occupied: OccupiedLines
): SegmentTables<Float64Array> {
  const costs = {
    horizontal: new Float64Array(grid.columnCount * grid.rowCount),
    vertical: new Float64Array(grid.columnCount * grid.rowCount),
  };
  for (const line of occupied)
    addLineCrowding(grid, line, line.horizontal ? costs.horizontal : costs.vertical);
  return costs;
}

function addLineCrowding(grid: SearchGrid, line: OccupiedLine, costs: Float64Array) {
  const { across, along, laneStride, segmentStride } = lineView(grid, line);
  for (
    let lane = lowerBound(across, line.axis - CROWDING_REACH);
    lane < across.length && across[lane] < line.axis + CROWDING_REACH;
    lane++
  ) {
    const distance = Math.abs(across[lane] - line.axis);
    // Running exactly on a used line is an overlap, which the search rules out separately.
    if (distance < ON_LINE) continue;
    const strength = CROWDING_STRENGTH * (1 - distance / CROWDING_REACH) ** 2;
    for (const range of line.ranges) {
      const length = range.max - range.min;
      if (length < LONG_RUN) continue;
      // Capping the cost makes nearby space cheaper than a long detour.
      const weight = (strength * Math.min(CROWDING_RUN_CAP, length)) / length;
      for (
        let segment = firstSegmentNear(along, range);
        segment < along.length - 1 && along[segment] < range.max;
        segment++
      )
        costs[lane * laneStride + segment * segmentStride] +=
          sharedLength(along, segment, range) * weight;
    }
  }
}

/**
 * Segments that lie on a used line. A route may cross a used line but never run along it.
 * Shared lengths are summed per segment before applying the tolerance, so a segment covered by
 * several tiny ranges still counts as overlapping.
 */
export function overlappingSegments(
  grid: SearchGrid,
  occupied: OccupiedLines
): SegmentTables<Uint8Array> {
  const overlaps = {
    horizontal: new Uint8Array(grid.columnCount * grid.rowCount),
    vertical: new Uint8Array(grid.columnCount * grid.rowCount),
  };
  const shared = new Float64Array(Math.max(grid.columnCount, grid.rowCount));
  for (const line of occupied) {
    const { across, along, laneStride, segmentStride } = lineView(grid, line);
    const lane = lowerBound(across, line.axis);
    if (across[lane] !== line.axis) continue;
    shared.fill(0, 0, along.length - 1);
    for (const range of line.ranges)
      for (
        let segment = firstSegmentNear(along, range);
        segment < along.length - 1 && along[segment] < range.max;
        segment++
      )
        shared[segment] += sharedLength(along, segment, range);
    const overlap = line.horizontal ? overlaps.horizontal : overlaps.vertical;
    for (let segment = 0; segment < along.length - 1; segment++)
      if (shared[segment] > ON_LINE) overlap[lane * laneStride + segment * segmentStride] = 1;
  }
  return overlaps;
}

/**
 * The grid seen from a line: `across` holds coordinates perpendicular to it and `along` holds
 * coordinates in its direction. Cell `lane, segment` has index
 * `lane * laneStride + segment * segmentStride`.
 */
function lineView({ xs, ys, columnCount }: SearchGrid, line: OccupiedLine) {
  return line.horizontal
    ? { across: ys, along: xs, laneStride: columnCount, segmentStride: 1 }
    : { across: xs, along: ys, laneStride: 1, segmentStride: columnCount };
}

/** The first segment along a line that can share length with `range`. */
function firstSegmentNear(along: readonly number[], range: Range) {
  return Math.max(0, lowerBound(along, range.min) - 1);
}

/** The length of segment `along[segment]..along[segment + 1]` that lies inside `range`. */
function sharedLength(along: readonly number[], segment: number, range: Range) {
  return Math.max(0, Math.min(along[segment + 1], range.max) - Math.max(along[segment], range.min));
}

/** The index of the first value that is not below `value` in an ascending list. */
function lowerBound(values: readonly number[], value: number) {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (values[middle] < value) low = middle + 1;
    else high = middle;
  }
  return low;
}
