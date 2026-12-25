function measureAtRest(styledSizes: ReadonlySet<number>) {
  const host = document.createElement('div');
  host.style.cssText =
    'position:absolute;top:0;left:0;width:0;height:0;overflow:hidden;contain:strict';
  const probes = [...styledSizes].map((styledSize) => {
    const element = document.createElement('div');
    element.style.cssText = 'position:absolute;top:0;left:0';
    element.style.width = `${styledSize}px`;
    host.append(element);
    return { styledSize, element };
  });
  document.body.append(host);
  const sizes = new Map(
    probes.map(({ styledSize, element }) => [styledSize, element.getBoundingClientRect().width])
  );
  host.remove();
  return sizes;
}

/**
 * Finds the exact size browsers give boxes with a styled size, which each engine rounds its own way.
 * A card can't tell: measuring it adds an error that grows with how far down the page it is.
 */
export function createBoxSizes() {
  let known = new Map<number, number>();
  let pixelRatio = 0;

  return (styledSizes: ReadonlySet<number>): ReadonlyMap<number, number> => {
    const isStale = pixelRatio !== window.devicePixelRatio;
    if (isStale || [...styledSizes].some((size) => !known.has(size))) {
      known = measureAtRest(styledSizes);
      pixelRatio = window.devicePixelRatio;
    }
    return known;
  };
}
