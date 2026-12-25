import type { DetailCommand, SharePort } from './contract';
export function detailShortcut(
  key: string,
  typing: boolean,
  state: { panelOpen: boolean; loaded: boolean; downloadable: boolean }
): DetailCommand | undefined {
  if (typing) return;
  switch (key.toLowerCase()) {
    case 'i':
      return { kind: 'toggle-panel' };
    case 'escape':
      return state.panelOpen ? { kind: 'close-panel' } : undefined;
    case 'd':
      return state.downloadable ? { kind: 'download' } : undefined;
    case 's':
      return state.loaded ? { kind: 'share' } : undefined;
  }
}
export async function shareWallpaperLink(
  url: string,
  port: SharePort
): Promise<'shared' | 'copied' | 'failed'> {
  if (port.share) {
    try {
      await port.share(url);
      return 'shared';
    } catch {}
  }
  try {
    await port.copy(url);
    return 'copied';
  } catch {
    return 'failed';
  }
}
