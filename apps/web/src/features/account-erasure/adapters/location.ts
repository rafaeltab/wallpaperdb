const pathOf = (path: string) =>
  `${(import.meta.env.VITE_BASE_PATH || '').replace(/\/+$/, '')}${path}`;

export const homeUrl = () => pathOf('/');

/**
 * What follows the receipt path, or null when this isn't the receipt page. A damaged link also
 * counts as one. The router isn't used, because it fails on a damaged percent-encoding.
 */
export function receiptTokenInLocation(): string | null {
  const receipts = pathOf('/erasure-status');
  const { pathname } = window.location;
  if (pathname !== receipts && !pathname.startsWith(`${receipts}/`)) return null;
  return pathname.slice(receipts.length + 1);
}

export const receiptUrl = (receiptToken: string) =>
  `${window.location.origin}${pathOf(`/erasure-status/${receiptToken}`)}`;

/** A new document, because the current one runs Clerk, which ends or changes the session while the
 * erasure runs. It replaces the settings page, so Back doesn't return to it. */
export const openReceipt = (receiptToken: string) =>
  window.location.replace(receiptUrl(receiptToken));
