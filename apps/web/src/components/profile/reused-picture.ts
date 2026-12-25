/** Browsers show an image they already loaded in this document again without asking the server.
 * A replaced picture keeps its URL, so the document would keep showing the old one. */
const confirmed = new Map<string, { refreshedAt: number; generation: number }>();
let generation = 0;

/** The URL fragment for a new image element. Another fragment keeps the browser from reusing an
 * image that this document loaded before it fetched the current one. */
export function pictureGeneration() {
  return generation;
}

/** Whether the loaded image shows what the server had at `refreshedAt`. Otherwise it fetches the
 * current picture, which a new element with the new generation shows. */
export async function showsCurrentPicture(source: string, refreshedAt: number): Promise<boolean> {
  const [url, shown = '0'] = source.split('#');
  const known = confirmed.get(url);
  // Without an earlier owner refresh, nothing in this document can have replaced the picture.
  if (!known?.refreshedAt) {
    confirmed.set(url, { refreshedAt, generation: 0 });
    return true;
  }
  if (known.refreshedAt >= refreshedAt && known.generation <= Number(shown)) return true;
  if (known.refreshedAt < refreshedAt) {
    // The browser stores this response for the new element.
    const response = await fetch(url, { cache: 'no-cache', mode: 'no-cors' });
    await response.arrayBuffer();
    confirmed.set(url, { refreshedAt, generation: ++generation });
  }
  return false;
}
