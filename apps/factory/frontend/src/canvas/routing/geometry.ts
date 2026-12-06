export type Point = { x: number; y: number };

/** A card on the canvas. Every card is an obstacle, but links use the first card with an id. */
export type Rect = {
  id: number;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Links from a stacked card always leave on its right side. */
  stacked?: boolean;
  /** Links enter a header from the side instead of from below. */
  header?: boolean;
  /** Narrows the bottom edge that incoming links spread across. */
  bottomPort?: { x: number; width: number };
};

export type Edge = { source: number; target: number };

/** An axis-aligned area given by its edge coordinates. */
export type Box = { left: number; top: number; right: number; bottom: number };
