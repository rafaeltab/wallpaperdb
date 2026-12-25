import { Button } from '@/components/ui/button';
import { deviceSizes } from '@/features/device-sizes';
import type { DeliveryProblem } from '@/features/wallpaper-delivery';
import type { useOriginalFacts } from '@/features/wallpaper-delivery/adapters/react';
import type { DownloadOptions } from '@/features/wallpaper-download';
import { currentDeviceSize } from '@/features/wallpaper-download/adapters/react';
import { sizeText } from './DownloadSizes';

const problems: Record<DeliveryProblem['kind'], string> = {
  pending: 'The original is still being checked. Other sizes follow soon.',
  unavailable: 'Other sizes are temporarily unavailable.',
  uninspectable: "The original can't be read, so it can't be converted.",
  failed: "Checking the original failed, so it can't be converted.",
  unsupported: "The original can't be converted.",
  missing: 'The original is no longer available.',
};

export type OriginalRead = ReturnType<typeof useOriginalFacts>;

/** Why there is nothing besides the original, and whether that can change soon. */
function onlyOriginal({ outcome }: OriginalRead) {
  if (!outcome) return { text: 'Checking what else is available…', temporary: false };
  const kind = outcome.problem?.kind;
  if (kind)
    return { text: problems[kind], temporary: kind === 'pending' || kind === 'unavailable' };
  return outcome.facts?.readiness === 'original-only'
    ? { text: "Some details are unknown, so this original can't be converted.", temporary: false }
    : { text: "This original can't be converted now.", temporary: true };
}

interface UnavailableSizesProps {
  original: OriginalRead;
  options?: DownloadOptions;
  expanded: boolean;
  retry: () => void;
}

export function UnavailableSizes({ original, options, expanded, retry }: UnavailableSizesProps) {
  if (!options?.color) {
    const { text, temporary } = onlyOriginal(original);
    return (
      <div
        role="status"
        className="flex items-center justify-between gap-3 text-xs text-muted-foreground"
      >
        <p>{text}</p>
        {temporary && (
          <Button
            variant="outline"
            size="sm"
            aria-label="Check other sizes again"
            disabled={original.retrying}
            onClick={retry}
          >
            Try again
          </Button>
        )}
      </div>
    );
  }
  const sizes = [
    currentDeviceSize(),
    ...deviceSizes.flatMap((group) => (expanded ? [...group.sizes, ...group.more] : group.sizes)),
  ];
  const kinds = new Set(sizes.map((size) => options.sizeAvailability(size)));
  return (
    <div className="space-y-1 text-xs text-muted-foreground empty:hidden">
      {options.largest && kinds.has('enlarges') && (
        <p>Too large: this picture is {sizeText(options.largest)}, and it is never enlarged.</p>
      )}
      {kinds.has('unsupported') && (
        <p>Unavailable: this size can't be made in this color and format.</p>
      )}
    </div>
  );
}
