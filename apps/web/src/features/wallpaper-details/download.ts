export interface OriginalDownloadPorts<Payload> {
  fetchOriginal(
    url: string
  ): Promise<{ readonly payload: Payload; readonly disposition: string | null }>;
  save(payload: Payload, filename: string): void;
}
/** An Asset URL can deliver another original later, so nothing is kept between downloads. Asset
 * names the file, because only its response knows which original it delivered. */
export async function downloadOriginal<Payload>(
  url: string,
  ports: OriginalDownloadPorts<Payload>
): Promise<void> {
  const { payload, disposition } = await ports.fetchOriginal(url);
  ports.save(payload, /filename="([^"]+)"/.exec(disposition ?? '')?.[1] ?? 'wallpaper');
}
