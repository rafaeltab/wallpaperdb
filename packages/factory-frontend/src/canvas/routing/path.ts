import type { Point } from './geometry.js';

/** Removes repeated points and points in the middle of a straight run. */
export function simplifyPath(input: readonly Point[]) {
  const points = input.filter((point, i) => !i || !samePoint(point, input[i - 1]));
  return points.filter((point, i) => {
    const before = points[i - 1];
    const after = points[i + 1];
    return !before || !after || !isStraight(before, point, after);
  });
}

function samePoint(a: Point, b: Point) {
  return a.x === b.x && a.y === b.y;
}

function isStraight(before: Point, point: Point, after: Point) {
  return (
    (before.x === point.x && after.x === point.x) || (before.y === point.y && after.y === point.y)
  );
}

const CORNER_RADIUS = 6;

/** SVG path data through `points`, with each corner rounded by a quadratic curve. */
export function roundedPathData(points: readonly Point[]) {
  let data = `M${points[0].x},${points[0].y}`;
  for (let i = 1; i < points.length - 1; i++) {
    const before = points[i - 1];
    const corner = points[i];
    const after = points[i + 1];
    const incoming = Math.abs(before.x - corner.x) + Math.abs(before.y - corner.y);
    const outgoing = Math.abs(after.x - corner.x) + Math.abs(after.y - corner.y);
    // Short segments get a smaller radius, so neighbouring curves never overlap.
    const radius = Math.min(CORNER_RADIUS, incoming / 2, outgoing / 2);
    const curveStart = towards(corner, before, radius, incoming);
    const curveEnd = towards(corner, after, radius, outgoing);
    data += ` L${curveStart.x},${curveStart.y} Q${corner.x},${corner.y} ${curveEnd.x},${curveEnd.y}`;
  }
  const last = points[points.length - 1];
  return `${data} L${last.x},${last.y}`;
}

/** The point `distance` along the straight segment of `length` from `from` to `to`. */
function towards(from: Point, to: Point, distance: number, length: number) {
  return {
    x: from.x + ((to.x - from.x) * distance) / length,
    y: from.y + ((to.y - from.y) * distance) / length,
  };
}
