// Prototype router: shortest independent paths. Crossings are allowed; cards are obstacles.
export type Rect = {
  id: number;
  x: number;
  y: number;
  width: number;
  height: number;
  stacked?: boolean;
  header?: boolean;
  bottomPort?: { x: number; width: number };
};
export type Point = { x: number; y: number };
export type Edge = { source: number; target: number };
export type CanvasRoute = Edge & {
  key: string;
  label: string;
  color: string;
  points: Point[];
  d: string;
  failed: boolean;
};
const colors = [
  '#78cbb7',
  '#aab7eb',
  '#d8b17c',
  '#d694b4',
  '#87b8de',
  '#b9c78d',
  '#c9a18c',
  '#a99bd0',
  '#82bab8',
  '#c9a0cc',
  '#c0b293',
];
function lowerBound(values: number[], value: number) {
  let low = 0,
    high = values.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (values[middle] < value) low = middle + 1;
    else high = middle;
  }
  return low;
}
class Queue {
  length = 0;
  score = 0;
  private keys: Int32Array | Float64Array;
  private scores = new Float64Array(1024);
  constructor(maximumKey: number) {
    this.keys = maximumKey <= 2_147_483_647 ? new Int32Array(1024) : new Float64Array(1024);
  }
  push(key: number, score: number) {
    if (this.length === this.keys.length) {
      const keys =
          this.keys instanceof Int32Array
            ? new Int32Array(this.length * 2)
            : new Float64Array(this.length * 2),
        scores = new Float64Array(this.length * 2);
      keys.set(this.keys);
      scores.set(this.scores);
      this.keys = keys;
      this.scores = scores;
    }
    let index = this.length++;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (this.scores[parent] <= score) break;
      this.keys[index] = this.keys[parent];
      this.scores[index] = this.scores[parent];
      index = parent;
    }
    this.keys[index] = key;
    this.scores[index] = score;
  }
  pop() {
    if (!this.length) return undefined;
    const first = this.keys[0];
    this.score = this.scores[0];
    const last = --this.length,
      key = this.keys[last],
      score = this.scores[last];
    if (!this.length) return first;
    let index = 0;
    while (index * 2 + 1 < this.length) {
      let child = index * 2 + 1;
      if (child + 1 < this.length && this.scores[child + 1] < this.scores[child]) child++;
      if (this.scores[child] >= score) break;
      this.keys[index] = this.keys[child];
      this.scores[index] = this.scores[child];
      index = child;
    }
    this.keys[index] = key;
    this.scores[index] = score;
    return first;
  }
}

function tidy(input: Point[]) {
  const points = input.filter((p, i) => !i || p.x !== input[i - 1].x || p.y !== input[i - 1].y);
  return points.filter(
    (p, i) =>
      !points[i - 1] ||
      !points[i + 1] ||
      !(
        (points[i - 1].x === p.x && points[i + 1].x === p.x) ||
        (points[i - 1].y === p.y && points[i + 1].y === p.y)
      )
  );
}
function rounded(points: Point[]) {
  let d = `M${points[0].x},${points[0].y}`;
  for (let i = 1; i < points.length - 1; i++) {
    const a = points[i - 1],
      b = points[i],
      c = points[i + 1],
      ab = Math.abs(a.x - b.x) + Math.abs(a.y - b.y),
      bc = Math.abs(c.x - b.x) + Math.abs(c.y - b.y),
      r = Math.min(6, ab / 2, bc / 2);
    const p = { x: b.x + ((a.x - b.x) * r) / ab, y: b.y + ((a.y - b.y) * r) / ab },
      q = { x: b.x + ((c.x - b.x) * r) / bc, y: b.y + ((c.y - b.y) * r) / bc };
    d += ` L${p.x},${p.y} Q${b.x},${b.y} ${q.x},${q.y}`;
  }
  const last = points[points.length - 1];
  return `${d} L${last.x},${last.y}`;
}
type Obstacle = { x: number; y: number; right: number; bottom: number };
type Bounds = { ox: number; oy: number; rx: number; by: number };
type Range = { min: number; max: number };
type OccupiedLines = ReadonlyMap<string, readonly Range[]>;
type Grid = { xs: number[]; ys: number[]; cols: number; rows: number };

function routeGrid(
  bounds: Bounds,
  obstacles: readonly Obstacle[],
  occupiedLines: OccupiedLines,
  start: Point,
  end: Point
): Grid {
  const { ox, oy, rx, by } = bounds;
  // Compress empty distances into one step. Cost still uses real pixels, so long detours remain expensive.
  const xx = new Set([ox, rx, start.x, end.x]),
    yy = new Set([oy, by, start.y, end.y]);
  for (const n of obstacles) {
    for (const x of [n.x - 4, n.x, n.right, n.right + 4]) if (x >= ox && x <= rx) xx.add(x);
    for (const y of [n.y - 4, n.y, n.bottom, n.bottom + 4]) if (y >= oy && y <= by) yy.add(y);
  }
  addOccupiedLanes(bounds, occupiedLines, xx, yy);
  addGapMidpoints(xx);
  addGapMidpoints(yy);
  const xs = [...xx].sort((a, b) => a - b);
  const ys = [...yy].sort((a, b) => a - b);
  return { xs, ys, cols: xs.length, rows: ys.length };
}

function addOccupiedLanes(
  bounds: Bounds,
  occupiedLines: OccupiedLines,
  xx: Set<number>,
  yy: Set<number>
) {
  const { ox, oy, rx, by } = bounds;
  // Give each used axis nearby parallel lanes. Perpendicular crossings remain available.
  for (const [key, ranges] of occupiedLines) {
    const horizontal = key.startsWith('h:'),
      axis = Number(key.slice(2));
    const low = horizontal ? oy : ox,
      high = horizontal ? by : rx;
    if (
      axis < low - 8 ||
      axis > high + 8 ||
      !ranges.some((r) => r.max >= (horizontal ? ox : oy) && r.min <= (horizontal ? rx : by))
    )
      continue;
    const longRun = ranges.some((r) => r.max - r.min >= 48);
    for (const lane of longRun ? [axis - 14, axis - 8, axis + 8, axis + 14] : [axis - 8, axis + 8])
      if (lane >= low && lane <= high) (horizontal ? yy : xx).add(lane);
  }
}

function addGapMidpoints(axes: Set<number>) {
  // Compact gaps need a middle lane when their outer lanes are already occupied.
  const values = [...axes].sort((a, b) => a - b);
  for (let i = 1; i < values.length; i++) {
    const gap = values[i] - values[i - 1];
    if (gap >= 8 && gap <= 160) axes.add((values[i] + values[i - 1]) / 2);
  }
}

function blockedCells({ xs, ys, cols, rows }: Grid, obstacles: readonly Obstacle[]) {
  const cell = (x: number, y: number) => y * cols + x;
  const blocked = new Uint8Array(cols * rows);
  for (const n of obstacles)
    for (let y = lowerBound(ys, n.y); y < rows && ys[y] <= n.bottom; y++) {
      const first = lowerBound(xs, n.x),
        last = lowerBound(xs, n.right);
      // The original obstacle test includes both boundaries.
      const until = last < cols && xs[last] === n.right ? last + 1 : last;
      blocked.fill(1, cell(first, y), cell(until, y));
    }
  return blocked;
}

function parallelCrowding({ xs, ys, cols, rows }: Grid, occupiedLines: OccupiedLines) {
  // Prefer breathing room along parallel runs, without penalizing crossings or short port fans.
  const horizontalCrowding = new Float64Array(cols * rows),
    verticalCrowding = new Float64Array(cols * rows);
  for (const [key, ranges] of occupiedLines) {
    const horizontal = key.startsWith('h:'),
      axis = Number(key.slice(2));
    const across = horizontal ? ys : xs,
      along = horizontal ? xs : ys,
      crowding = horizontal ? horizontalCrowding : verticalCrowding;
    addLineCrowding(across, along, crowding, axis, ranges, horizontal, cols);
  }
  return { horizontalCrowding, verticalCrowding };
}

function addLineCrowding(
  across: number[],
  along: number[],
  crowding: Float64Array,
  axis: number,
  ranges: readonly Range[],
  horizontal: boolean,
  cols: number
) {
  for (let i = lowerBound(across, axis - 14); i < across.length && across[i] < axis + 14; i++) {
    const distance = Math.abs(across[i] - axis);
    if (distance < 1e-6) continue;
    const strength = 3 * (1 - distance / 14) ** 2;
    for (const range of ranges) {
      const length = range.max - range.min;
      if (length < 48) continue;
      // A capped cost encourages using nearby space before considering a long detour.
      const weight = (strength * Math.min(80, length)) / length;
      for (
        let j = Math.max(0, lowerBound(along, range.min) - 1);
        j < along.length - 1 && along[j] < range.max;
        j++
      ) {
        const shared = Math.max(
          0,
          Math.min(along[j + 1], range.max) - Math.max(along[j], range.min)
        );
        crowding[horizontal ? i * cols + j : j * cols + i] += shared * weight;
      }
    }
  }
}

function segmentOverlaps({ xs, ys, cols, rows }: Grid, occupiedLines: OccupiedLines) {
  const cell = (x: number, y: number) => y * cols + x;
  // Occupied runs stay fixed throughout this search. Only segments on an
  // occupied axis can overlap. Sum ranges in their original order before
  // applying the same tolerance as the point-wise overlap calculation.
  const horizontalOverlap = new Uint8Array(cols * rows),
    verticalOverlap = new Uint8Array(cols * rows),
    segmentOverlap = new Float64Array(Math.max(cols, rows));
  for (const [key, ranges] of occupiedLines) {
    const horizontal = key.startsWith('h:'),
      axis = Number(key.slice(2)),
      across = horizontal ? ys : xs,
      along = horizontal ? xs : ys,
      i = lowerBound(across, axis);
    if (across[i] !== axis) continue;
    segmentOverlap.fill(0, 0, along.length - 1);
    for (const range of ranges)
      for (
        let j = Math.max(0, lowerBound(along, range.min) - 1);
        j < along.length - 1 && along[j] < range.max;
        j++
      )
        segmentOverlap[j] += Math.max(
          0,
          Math.min(along[j + 1], range.max) - Math.max(along[j], range.min)
        );
    const overlap = horizontal ? horizontalOverlap : verticalOverlap;
    for (let j = 0; j < along.length - 1; j++)
      if (segmentOverlap[j] > 1e-6) overlap[horizontal ? cell(j, i) : cell(i, j)] = 1;
  }
  return { horizontalOverlap, verticalOverlap };
}

function routeMoves(
  cols: number,
  { horizontalOverlap, verticalOverlap }: ReturnType<typeof segmentOverlaps>,
  { horizontalCrowding, verticalCrowding }: ReturnType<typeof parallelCrowding>
) {
  function move(dx: number, dy: number, overlap: Uint8Array, crowding: Float64Array) {
    const cellOffset = dy * cols + dx;
    // A segment is stored at its left or top endpoint.
    return {
      dx,
      dy,
      axis: dy === 0 ? 0 : 1,
      cellOffset,
      segmentOffset: Math.min(0, cellOffset),
      overlap,
      crowding,
    };
  }
  // Neighbor order breaks ties between paths with the same score.
  return [
    move(1, 0, horizontalOverlap, horizontalCrowding),
    move(-1, 0, horizontalOverlap, horizontalCrowding),
    move(0, 1, verticalOverlap, verticalCrowding),
    move(0, -1, verticalOverlap, verticalCrowding),
  ];
}

function traceRoute({ xs, ys, cols }: Grid, previous: Int32Array, final: number) {
  const path: Point[] = [];
  for (let at = final; at !== -1; at = previous[at]) {
    const p = Math.floor(at / 3);
    path.push({ x: xs[p % cols], y: ys[Math.floor(p / cols)] });
  }
  return final < 0 ? undefined : path.reverse();
}

function edgesAtPhysicalPosition(
  nodeId: number,
  physicalKeys: Map<number, string>,
  edgesByPosition: Map<string, Edge[]>
): Edge[] {
  // A collapsed header can represent both a parent and its hidden children.
  return edgesByPosition.get(physicalKeys.get(nodeId) ?? '') ?? [];
}

function destinationPort(target: Rect, right: boolean, incoming: Edge[], edge: Edge): Point {
  return target.header
    ? {
        x: right ? target.x + target.width : target.x,
        y: target.y + (target.height * (incoming.indexOf(edge) + 1)) / (incoming.length + 1),
      }
    : {
        x:
          (target.bottomPort?.x ?? target.x) +
          ((target.bottomPort?.width ?? target.width) * (incoming.indexOf(edge) + 1)) /
            (incoming.length + 1),
        y: target.y + target.height,
      };
}

function indexNodes(nodes: Rect[]): Map<number, Rect> {
  const nodeById = new Map<number, Rect>();
  for (const node of nodes) if (!nodeById.has(node.id)) nodeById.set(node.id, node);
  return nodeById;
}

function groupEdgesByPosition(
  edges: Edge[],
  physicalKeys: ReadonlyMap<number, string>,
  outgoingByPosition: Map<string, Edge[]>,
  incomingByPosition: Map<string, Edge[]>
) {
  for (const edge of edges) {
    for (const [id, positions] of [
      [edge.source, outgoingByPosition],
      [edge.target, incomingByPosition],
    ] as const) {
      const key = physicalKeys.get(id);
      if (key === undefined) continue;
      const group = positions.get(key);
      if (group) group.push(edge);
      else positions.set(key, [edge]);
    }
  }
}

function reserveTerminals(
  ports: readonly ({ from: Point; start: Point; end: Point; to: Point } | undefined)[],
  remember: (a: Point, b: Point) => void
) {
  // Reserve every terminal before routing, so later ports cannot land on an earlier run.
  for (const port of ports)
    if (port) {
      remember(port.from, port.start);
      remember(port.end, port.to);
    }
}

/** A session retains only the preceding completed scene's validated search footprints. */
export function createCanvasRouter() {
  type Cached = { signatures: string[]; link: CanvasRoute };
  let previous = new Map<string, Cached>();
  return function* (
    nodes: Rect[],
    edges: Edge[],
    width: number,
    height: number
  ): Generator<CanvasRoute> {
    const nodeById = indexNodes(nodes);
    const physicalKeys = new Map(
      [...nodeById].map(([id, node]) => [id, `${node.x}:${node.y}:${node.width}:${node.height}`])
    );
    const outgoingByPosition = new Map<string, Edge[]>(),
      incomingByPosition = new Map<string, Edge[]>();
    groupEdgesByPosition(edges, physicalKeys, outgoingByPosition, incomingByPosition);
    const occupiedLines = new Map<string, { min: number; max: number }[]>();
    const remember = (a: Point, b: Point) => {
      const h = a.y === b.y,
        key = h ? `h:${a.y}` : `v:${a.x}`,
        ranges = occupiedLines.get(key) ?? [];
      ranges.push({
        min: Math.min(h ? a.x : a.y, h ? b.x : b.y),
        max: Math.max(h ? a.x : a.y, h ? b.x : b.y),
      });
      occupiedLines.set(key, ranges);
    };
    const ports = edges.map((edge) => {
      const a = nodeById.get(edge.source),
        b = nodeById.get(edge.target);
      if (!a || !b) return undefined;
      const outgoing = edgesAtPhysicalPosition(a.id, physicalKeys, outgoingByPosition),
        incoming = edgesAtPhysicalPosition(b.id, physicalKeys, incomingByPosition),
        left = !a.stacked && b.x + b.width / 2 <= a.x + a.width / 2;
      const from = {
        x: left ? a.x : a.x + a.width,
        y: a.y + (a.height * (outgoing.indexOf(edge) + 1)) / (outgoing.length + 1),
      };
      const right = a.x + a.width / 2 > b.x + b.width / 2;
      const to = destinationPort(b, right, incoming, edge);
      const start = { x: from.x + (left ? -20 : 20), y: from.y },
        end = b.header ? { x: to.x + (right ? 20 : -20), y: to.y } : { x: to.x, y: to.y + 20 };
      return { a, b, from, to, start, end };
    });
    reserveTerminals(ports, remember);
    const nextCache = new Map<string, Cached>();
    for (const [index, edge] of edges.entries()) {
      const port = ports[index];
      if (!port) continue;
      const { a, b, from, to, start, end } = port;
      const prepareSearch = (margin: number) => {
        const ox = Math.max(0, Math.min(a.x, b.x) - margin),
          oy = Math.max(0, Math.min(a.y, b.y) - margin),
          rx = Math.min(width + 64, Math.max(a.x + a.width, b.x + b.width) + margin),
          by = Math.min(height + 64, Math.max(a.y + a.height, b.y + b.height) + margin);
        const obstacles = nodes
          .filter(
            (n) =>
              n.x + n.width + 16 >= ox &&
              n.x - 16 <= rx &&
              n.y + n.height + 16 >= oy &&
              n.y - 16 <= by
          )
          .map((n) => ({
            x: n.x - 12,
            y: n.y - 12,
            right: n.x + n.width + 12,
            bottom: n.y + n.height + 12,
          }));
        // Leave turning room at other routes' entry/exit points, including future routes.
        for (const [otherIndex, other] of ports.entries()) {
          if (otherIndex === index || !other) continue;
          for (const p of [other.start, other.end]) {
            if (
              p.x < ox ||
              p.x > rx ||
              p.y < oy ||
              p.y > by ||
              Math.hypot(p.x - start.x, p.y - start.y) < 3 ||
              Math.hypot(p.x - end.x, p.y - end.y) < 3
            )
              continue;
            obstacles.push({ x: p.x - 2, y: p.y - 2, right: p.x + 2, bottom: p.y + 2 });
          }
        }
        return { ox, oy, rx, by, obstacles };
      };
      const signature = ({ ox, oy, rx, by, obstacles }: ReturnType<typeof prepareSearch>) => {
        // Ports can lie outside a clipped search window. Include their axes too,
        // because the grid always contains the start and end coordinates.
        const minX = Math.min(ox, rx, start.x, end.x),
          maxX = Math.max(ox, rx, start.x, end.x),
          minY = Math.min(oy, by, start.y, end.y),
          maxY = Math.max(oy, by, start.y, end.y);
        const occupied = [...occupiedLines].flatMap(([key, ranges]) => {
          const horizontal = key.startsWith('h:'),
            axis = Number(key.slice(2)),
            low = horizontal ? minY : minX,
            high = horizontal ? maxY : maxX,
            alongLow = horizontal ? minX : minY,
            alongHigh = horizontal ? maxX : maxY;
          if (axis < low - 14 || axis > high + 14) return [];
          const relevant = ranges.filter(
            (range) => range.max >= alongLow && range.min <= alongHigh
          );
          if (!relevant.length) return [];
          // A distant long run on this same axis changes the parallel lanes.
          return [[key, relevant, ranges.some((range) => range.max - range.min >= 48)]];
        });
        return JSON.stringify([from, to, start, end, ox, oy, rx, by, obstacles, occupied]);
      };
      const margins = [256, 768, Math.max(width, height)];
      const cacheKey = `${index}:${edge.source}-${edge.target}`;
      const cached = previous.get(cacheKey);
      if (
        cached?.signatures.every(
          (value, attempt) => value === signature(prepareSearch(margins[attempt]))
        )
      ) {
        nextCache.set(cacheKey, cached);
        for (let i = 1; i < cached.link.points.length; i++)
          remember(cached.link.points[i - 1], cached.link.points[i]);
        yield cached.link;
        continue;
      }
      const signatures: string[] = [];
      const findRoute = (margin: number) => {
        const prepared = prepareSearch(margin);
        const { obstacles } = prepared;
        signatures.push(signature(prepared));
        const geometry = routeGrid(prepared, obstacles, occupiedLines, start, end);
        const { xs, ys, cols, rows } = geometry;
        const cell = (x: number, y: number) => y * cols + x;
        const blocked = blockedCells(geometry, obstacles);
        const crowding = parallelCrowding(geometry, occupiedLines);
        const sx = xs.indexOf(start.x),
          sy = ys.indexOf(start.y),
          ex = xs.indexOf(end.x),
          ey = ys.indexOf(end.y),
          encode = (x: number, y: number, d: number) => cell(x, y) * 3 + d;
        const overlaps = segmentOverlaps(geometry, occupiedLines);
        const moves = routeMoves(cols, overlaps, crowding);
        const costs = new Float64Array(cols * rows * 3).fill(Infinity),
          previous = new Int32Array(costs.length).fill(-1),
          queue = new Queue(costs.length - 1),
          initial = encode(sx, sy, 2);
        costs[initial] = 0;
        queue.push(initial, 0);
        for (let current = queue.pop(); current !== undefined; current = queue.pop()) {
          const at = Math.floor(current / 3),
            x = at % cols,
            y = Math.floor(at / cols),
            dir = current % 3,
            baseCost = costs[current],
            px = xs[x],
            py = ys[y];
          if (queue.score > baseCost + Math.abs(px - end.x) + Math.abs(py - end.y) + 1e-6) continue;
          if (x === ex && y === ey) return traceRoute(geometry, previous, current);
          for (let index = 0; index < moves.length; index++) {
            const move = moves[index],
              nx = x + move.dx,
              ny = y + move.dy,
              nextCell = at + move.cellOffset;
            if (nx < 0 || nx >= cols || ny < 0 || ny >= rows || blocked[nextCell]) continue;
            const next = nextCell * 3 + move.axis;
            // Every step adds nonnegative distance, turn and crowding costs.
            if (baseCost >= costs[next]) continue;
            const qx = xs[nx],
              qy = ys[ny],
              segment = at + move.segmentOffset;
            if (move.overlap[segment]) continue;
            const cost =
              baseCost +
              Math.abs(px - qx) +
              Math.abs(py - qy) +
              (move.axis !== dir ? 5 : 0) +
              move.crowding[segment];
            if (cost >= costs[next]) continue;
            costs[next] = cost;
            previous[next] = current;
            queue.push(next, cost + Math.abs(qx - end.x) + Math.abs(qy - end.y));
          }
        }
        return undefined;
      };
      const grid = findRoute(margins[0]) ?? findRoute(margins[1]) ?? findRoute(margins[2]);
      const points = grid ? tidy([from, ...grid, to]) : [from, to];
      for (let i = 1; i < points.length; i++) remember(points[i - 1], points[i]);
      const link = {
        ...edge,
        key: `${edge.source}-${edge.target}`,
        label: index < 26 ? String.fromCharCode(65 + index) : String(index + 1),
        color: colors[index % colors.length],
        points,
        d: rounded(points),
        failed: !grid,
      };
      nextCache.set(cacheKey, { signatures, link });
      yield link;
    }
    previous = nextCache;
  };
}

export function routeCanvas(nodes: Rect[], edges: Edge[], width: number, height: number) {
  return [...createCanvasRouter()(nodes, edges, width, height)];
}
