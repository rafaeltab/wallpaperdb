import type { Box, Point } from './geometry.js';

export type Range = { min: number; max: number };

/** The routed segments on one horizontal or vertical line. */
export type OccupiedLine = {
  readonly key: string;
  readonly horizontal: boolean;
  /** The y coordinate of a horizontal line, or the x coordinate of a vertical one. */
  readonly axis: number;
  /** Covered spans along the line, in the order they were added. */
  readonly ranges: Range[];
};

/**
 * Lines used by reserved terminals and by links routed earlier in the scene. Later searches add
 * lanes beside these lines, never run along them, and pay extra for running close beside them.
 *
 * Lines and their ranges keep insertion order. Searches add up floating-point costs in this
 * order, so changing it can change the chosen routes.
 */
export class OccupiedLines implements Iterable<OccupiedLine> {
  private readonly lines = new Map<string, OccupiedLine>();

  /**
   * Records the straight segment from `a` to `b`. A zero-length segment counts as horizontal. A
   * failed route's diagonal line is recorded as a vertical line at `a.x`.
   */
  add(a: Point, b: Point) {
    const horizontal = a.y === b.y;
    const axis = horizontal ? a.y : a.x;
    const key = `${horizontal ? 'h' : 'v'}:${axis}`;
    let line = this.lines.get(key);
    if (!line) {
      line = { key, horizontal, axis, ranges: [] };
      this.lines.set(key, line);
    }
    line.ranges.push(horizontal ? span(a.x, b.x) : span(a.y, b.y));
  }

  addPath(points: readonly Point[]) {
    for (let i = 1; i < points.length; i++) this.add(points[i - 1], points[i]);
  }

  [Symbol.iterator]() {
    return this.lines.values();
  }
}

function span(a: number, b: number): Range {
  return { min: Math.min(a, b), max: Math.max(a, b) };
}

/**
 * A box seen from a line: `low..high` spans the box across the line, and `alongLow..alongHigh`
 * spans it in the line's direction.
 */
export function spansFrom(line: OccupiedLine, { left, top, right, bottom }: Box) {
  return line.horizontal
    ? { low: top, high: bottom, alongLow: left, alongHigh: right }
    : { low: left, high: right, alongLow: top, alongHigh: bottom };
}
