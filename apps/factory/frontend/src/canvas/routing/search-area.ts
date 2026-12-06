import type { Box, Point, Rect } from './geometry.js';
import { CROWDING_REACH, LONG_RUN } from './grid.js';
import { type OccupiedLines, spansFrom } from './occupied-lines.js';
import type { Port } from './ports.js';

/** The part of the canvas one search may use, and what blocks it there. */
export type SearchArea = { bounds: Box; obstacles: Box[] };

export type SearchScene = {
  nodes: readonly Rect[];
  /** Ports in edge order. A link's own port is at its index. */
  ports: readonly (Port | undefined)[];
  canvas: { width: number; height: number };
};

/** How far a search may extend past the canvas edge. */
const CANVAS_OVERSHOOT = 64;
/** Cards this close outside the bounds still become obstacles. */
const NEARBY_CARD = 16;
/** Space kept clear around every card. */
const CARD_CLEARANCE = 12;
/** Space kept clear around other links' terminals, so they can still turn. */
const TERMINAL_CLEARANCE = 2;
/** A terminal this close to the link's own start or end is treated as shared and left open. */
const SHARED_TERMINAL = 3;

/**
 * The area within `margin` of the link's two cards, clipped near the canvas, with nearby cards and
 * other links' terminals as obstacles.
 */
export function searchArea(
  { nodes, ports, canvas }: SearchScene,
  { port, index }: { port: Port; index: number },
  margin: number
): SearchArea {
  const { source, target } = port;
  const bounds = {
    left: Math.max(0, Math.min(source.x, target.x) - margin),
    top: Math.max(0, Math.min(source.y, target.y) - margin),
    right: Math.min(
      canvas.width + CANVAS_OVERSHOOT,
      Math.max(source.x + source.width, target.x + target.width) + margin
    ),
    bottom: Math.min(
      canvas.height + CANVAS_OVERSHOOT,
      Math.max(source.y + source.height, target.y + target.height) + margin
    ),
  };
  const obstacles = nodes.filter((node) => isNear(node, bounds)).map(cardObstacle);
  // Includes terminals of links routed later in the scene.
  for (const [otherIndex, other] of ports.entries()) {
    if (otherIndex === index || !other) continue;
    for (const terminal of [other.start, other.end])
      if (contains(bounds, terminal) && !isShared(terminal, port))
        obstacles.push(terminalObstacle(terminal));
  }
  return { bounds, obstacles };
}

function isNear(node: Rect, bounds: Box) {
  return (
    node.x + node.width + NEARBY_CARD >= bounds.left &&
    node.x - NEARBY_CARD <= bounds.right &&
    node.y + node.height + NEARBY_CARD >= bounds.top &&
    node.y - NEARBY_CARD <= bounds.bottom
  );
}

function cardObstacle(node: Rect): Box {
  return {
    left: node.x - CARD_CLEARANCE,
    top: node.y - CARD_CLEARANCE,
    right: node.x + node.width + CARD_CLEARANCE,
    bottom: node.y + node.height + CARD_CLEARANCE,
  };
}

function contains(bounds: Box, point: Point) {
  return (
    point.x >= bounds.left &&
    point.x <= bounds.right &&
    point.y >= bounds.top &&
    point.y <= bounds.bottom
  );
}

function isShared(terminal: Point, port: Port) {
  return (
    Math.hypot(terminal.x - port.start.x, terminal.y - port.start.y) < SHARED_TERMINAL ||
    Math.hypot(terminal.x - port.end.x, terminal.y - port.end.y) < SHARED_TERMINAL
  );
}

function terminalObstacle(terminal: Point): Box {
  return {
    left: terminal.x - TERMINAL_CLEARANCE,
    top: terminal.y - TERMINAL_CLEARANCE,
    right: terminal.x + TERMINAL_CLEARANCE,
    bottom: terminal.y + TERMINAL_CLEARANCE,
  };
}

/**
 * Everything a search reads, as a comparable string. A later scene can reuse a route when every
 * search that produced it would see the same footprint again.
 */
export function searchFootprint(port: Port, area: SearchArea, occupied: OccupiedLines) {
  const { from, to, start, end } = port;
  const { left, top, right, bottom } = area.bounds;
  // Ports can lie outside clipped bounds, and the grid always contains them.
  const reach = {
    left: Math.min(left, right, start.x, end.x),
    top: Math.min(top, bottom, start.y, end.y),
    right: Math.max(left, right, start.x, end.x),
    bottom: Math.max(top, bottom, start.y, end.y),
  };
  const lines = [];
  for (const line of occupied) {
    const { low, high, alongLow, alongHigh } = spansFrom(line, reach);
    // Lines farther away can neither add lanes nor change crowding costs.
    if (line.axis < low - CROWDING_REACH || line.axis > high + CROWDING_REACH) continue;
    const relevant = line.ranges.filter((range) => range.max >= alongLow && range.min <= alongHigh);
    if (!relevant.length) continue;
    // A distant long run on the same line still changes the lanes beside it.
    const longRun = line.ranges.some((range) => range.max - range.min >= LONG_RUN);
    lines.push([line.key, relevant, longRun]);
  }
  return JSON.stringify([from, to, start, end, area.bounds, area.obstacles, lines]);
}
