import type { ErasureReceipt } from './receipt';

/**
 * PROVISIONAL (#1375, #1376): how long a receipt can be read, and that the date for remaining
 * copies is unknown until #1372 and #1377, still await confirmation. Keep every text that depends
 * on them here.
 */
export const receiptLifetime =
  'This page stays available until 14 days after the deletion completes.';
export function copiesText(expiryDate: string | null): string {
  return expiryDate
    ? `Copies that remain in message queues and backups expire by ${expiryDate}.`
    : "Copies can remain in message queues and backups for a while. The date when the last of them expires isn't known yet.";
}

export interface ErasureStep {
  readonly name: string;
  readonly state: string;
  readonly detail?: string;
  /** A requested step gets no confirmation, so it never becomes confirmed. */
  readonly progress: 'working' | 'requested' | 'confirmed';
}

function wallpaperCount(count: number | null): string | undefined {
  if (count === null) return undefined;
  return count === 1 ? '1 Wallpaper deleted.' : `${count} Wallpapers deleted.`;
}

const inProgress = { state: 'In progress', progress: 'working' } as const;
const deleted = { state: 'Deleted', progress: 'confirmed' } as const;

export function erasureSteps(receipt: ErasureReceipt): ErasureStep[] {
  return [
    { name: 'Profile', ...deleted },
    {
      name: 'Wallpapers',
      ...(receipt.wallpapers === 'deleted' ? deleted : inProgress),
      detail: wallpaperCount(receipt.deletedWallpapers),
    },
    {
      name: 'Image files',
      ...(receipt.assets === 'withdrawn'
        ? {
            state: 'No longer available',
            progress: 'confirmed',
            detail: 'Their removal from storage is scheduled and can take longer.',
          }
        : inProgress),
    },
    {
      name: 'Search',
      state: 'Removal requested',
      progress: 'requested',
      detail: "Search doesn't confirm the removal, so this step stays as it is.",
    },
    { name: 'Sign-in account', ...(receipt.identity === 'deleted' ? deleted : inProgress) },
  ];
}

export function summaryText(receipt: ErasureReceipt): { title: string; detail: string } {
  if (receipt.completed)
    return {
      title: 'Deletion completed',
      detail: 'Every service that confirms its part has done so.',
    };
  if (erasureSteps(receipt).every((step) => step.progress !== 'working'))
    return {
      title: 'Deletion in progress',
      detail: 'The services have reported their parts. Their final confirmation is still pending.',
    };
  return {
    title: 'Deletion in progress',
    detail: 'This page updates by itself. You can close it and come back with your link.',
  };
}
