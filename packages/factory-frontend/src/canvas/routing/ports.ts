import type { Edge, Point, Rect } from './geometry.js';

/** Where one link leaves its source card and enters its target card. */
export type Port = {
  source: Rect;
  target: Rect;
  /** On the side of the source card. */
  from: Point;
  /** The first searched point, one lead-in step out from `from`. */
  start: Point;
  /** The last searched point, one lead-in step out from `to`. */
  end: Point;
  /** On the target card: its side for a header, otherwise its bottom edge. */
  to: Point;
};

const LEAD_IN = 20;

/** Ports in edge order. An edge whose source or target card is missing gets `undefined`. */
export function placePorts(nodes: readonly Rect[], edges: readonly Edge[]) {
  const cards = new Map<number, Rect>();
  for (const node of nodes) if (!cards.has(node.id)) cards.set(node.id, node);
  // A collapsed header can stand for a parent and its hidden children. Their links share the
  // header's sides, so links are grouped by card position rather than by card id.
  const positionOf = new Map<number, string>();
  for (const [id, card] of cards)
    positionOf.set(id, `${card.x}:${card.y}:${card.width}:${card.height}`);
  const linksAt = {
    source: linksByPosition(positionOf, edges, 'source'),
    target: linksByPosition(positionOf, edges, 'target'),
  };
  return edges.map((edge) => placePort(edge, cards, linksAt));
}

type LinksAtCard = (card: Rect) => readonly Edge[];

function placePort(
  edge: Edge,
  cards: ReadonlyMap<number, Rect>,
  linksAt: { source: LinksAtCard; target: LinksAtCard }
): Port | undefined {
  const source = cards.get(edge.source);
  const target = cards.get(edge.target);
  if (!source || !target) return undefined;
  const sourceCenter = source.x + source.width / 2;
  const targetCenter = target.x + target.width / 2;
  const exitsLeft = !source.stacked && targetCenter <= sourceCenter;
  const entersFromRight = sourceCenter > targetCenter;
  const targetLinks = linksAt.target(target);
  return {
    source,
    target,
    ...exit(source, exitsLeft, linksAt.source(source), edge),
    ...(target.header
      ? headerEntry(target, entersFromRight, targetLinks, edge)
      : bottomEntry(target, targetLinks, edge)),
  };
}

/** Leaves from the side of the source card facing the target, or the right side when stacked. */
function exit(source: Rect, exitsLeft: boolean, links: readonly Edge[], edge: Edge) {
  const from = {
    x: exitsLeft ? source.x : source.x + source.width,
    y: spread(source.y, source.height, links, edge),
  };
  return { from, start: { x: from.x + (exitsLeft ? -LEAD_IN : LEAD_IN), y: from.y } };
}

/** Enters a header from the side facing the source card. */
function headerEntry(target: Rect, fromRight: boolean, links: readonly Edge[], edge: Edge) {
  const to = {
    x: fromRight ? target.x + target.width : target.x,
    y: spread(target.y, target.height, links, edge),
  };
  return { to, end: { x: to.x + (fromRight ? LEAD_IN : -LEAD_IN), y: to.y } };
}

/** Enters a card from below, spread across its bottom port. */
function bottomEntry(target: Rect, links: readonly Edge[], edge: Edge) {
  const to = {
    x: spread(
      target.bottomPort?.x ?? target.x,
      target.bottomPort?.width ?? target.width,
      links,
      edge
    ),
    y: target.y + target.height,
  };
  return { to, end: { x: to.x, y: to.y + LEAD_IN } };
}

/** Spaces the links that share a card side evenly along it, in edge order. */
function spread(origin: number, length: number, links: readonly Edge[], edge: Edge) {
  return origin + (length * (links.indexOf(edge) + 1)) / (links.length + 1);
}

/** Groups links by the position of the card at one end, in edge order. */
function linksByPosition(
  positionOf: ReadonlyMap<number, string>,
  edges: readonly Edge[],
  end: keyof Edge
): LinksAtCard {
  const groups = new Map<string, Edge[]>();
  for (const edge of edges) {
    const position = positionOf.get(edge[end]);
    if (position === undefined) continue;
    const group = groups.get(position);
    if (group) group.push(edge);
    else groups.set(position, [edge]);
  }
  return (card) => groups.get(positionOf.get(card.id) ?? '') ?? [];
}
