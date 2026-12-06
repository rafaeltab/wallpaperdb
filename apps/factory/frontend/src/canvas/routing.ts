import type { Edge, Point, Rect } from './routing/geometry.js';
import { OccupiedLines } from './routing/occupied-lines.js';
import { findGridPath } from './routing/path-search.js';
import { roundedPathData, simplifyPath } from './routing/path.js';
import { type Port, placePorts } from './routing/ports.js';
import { type SearchScene, searchArea, searchFootprint } from './routing/search-area.js';

export type { Edge, Point, Rect };

export type CanvasRoute = Edge & {
  key: string;
  label: string;
  color: string;
  points: Point[];
  /** SVG path data with rounded corners. */
  d: string;
  /** No path was found, so `points` is a straight line from source to target. */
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

type Scene = SearchScene & {
  /** Lines used by reserved terminals and by the links routed so far. */
  occupied: OccupiedLines;
};

/** A finished route, with the footprint of every search that produced it. */
type CachedRoute = { footprints: string[]; route: CanvasRoute };

/**
 * Creates a router that draws each edge as a path of right-angled segments around the cards.
 * Routes are yielded one at a time in edge order. Each route changes the cost of later ones,
 * because later searches avoid running on or close beside earlier routes.
 *
 * A link searches with a margin of 256 around its two cards first, then 768, then the whole
 * canvas. When none of them finds a path, the link becomes a straight, failed line.
 *
 * The router remembers the previous completed scene. A link is reused from it when every search
 * that produced the link would see the same footprint again.
 */
export function createCanvasRouter() {
  let previousScene = new Map<string, CachedRoute>();
  return function* routeScene(
    nodes: Rect[],
    edges: Edge[],
    width: number,
    height: number
  ): Generator<CanvasRoute> {
    const ports = placePorts(nodes, edges);
    const scene: Scene = { nodes, ports, canvas: { width, height }, occupied: new OccupiedLines() };
    // Reserve every terminal first, so no link runs over another link's terminal.
    for (const port of ports) {
      if (!port) continue;
      scene.occupied.add(port.from, port.start);
      scene.occupied.add(port.end, port.to);
    }
    const margins = [256, 768, Math.max(width, height)];
    const nextScene = new Map<string, CachedRoute>();
    for (const [index, edge] of edges.entries()) {
      const port = ports[index];
      if (!port) continue;
      const link = { edge, index, port };
      const cacheKey = `${index}:${edge.source}-${edge.target}`;
      const cached = previousScene.get(cacheKey);
      const result =
        cached && isStillValid(cached, scene, link, margins)
          ? cached
          : routeLink(scene, link, margins);
      nextScene.set(cacheKey, result);
      scene.occupied.addPath(result.route.points);
      yield result.route;
    }
    previousScene = nextScene;
  };
}

/** One edge with resolved ports, at its position in the scene's edge order. */
type Link = { edge: Edge; index: number; port: Port };

/** Every search that produced the cached route would see the same footprint again. */
function isStillValid(cached: CachedRoute, scene: Scene, link: Link, margins: readonly number[]) {
  return cached.footprints.every(
    (footprint, attempt) =>
      footprint ===
      searchFootprint(link.port, searchArea(scene, link, margins[attempt]), scene.occupied)
  );
}

function routeLink(scene: Scene, link: Link, margins: readonly number[]): CachedRoute {
  const { edge, index, port } = link;
  const footprints: string[] = [];
  let path: Point[] | undefined;
  for (const margin of margins) {
    const area = searchArea(scene, link, margin);
    footprints.push(searchFootprint(port, area, scene.occupied));
    path = findGridPath(area, scene.occupied, port.start, port.end);
    if (path) break;
  }
  const points = path ? simplifyPath([port.from, ...path, port.to]) : [port.from, port.to];
  const route = {
    ...edge,
    key: `${edge.source}-${edge.target}`,
    label: index < 26 ? String.fromCharCode(65 + index) : String(index + 1),
    color: colors[index % colors.length],
    points,
    d: roundedPathData(points),
    failed: !path,
  };
  return { footprints, route };
}

export function routeCanvas(nodes: Rect[], edges: Edge[], width: number, height: number) {
  return [...createCanvasRouter()(nodes, edges, width, height)];
}
