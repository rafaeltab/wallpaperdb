import type { ReactNode } from 'react';
import type { DeliveryProblem } from '@/features/wallpaper-delivery';
import type { DownloadOptions, SizeOutcome } from '@/features/wallpaper-download';
import { type DownloadTarget, sizeText } from './DownloadSizes';

function Warning({ children }: { children: ReactNode }) {
  return <p className="text-amber-700 dark:text-amber-400">{children}</p>;
}

/** What the chosen size does to the picture. */
export function OutcomeNotes({
  target,
  outcome,
}: {
  target: DownloadTarget;
  outcome?: SizeOutcome;
}) {
  if (!target.size || !outcome) return null;
  if (outcome.kind !== 'available')
    return (
      <Warning>
        {sizeText(target.size)} isn't available in this color and format. Choose another size, color
        or format.
      </Warning>
    );
  return (
    <>
      {outcome.reshaped && (
        <Warning>
          This shape differs from the original. The whole picture fits inside{' '}
          {sizeText(target.size)}, without cropping or stretching.
        </Warning>
      )}
      {outcome.losses.length > 0 && <Warning>{outcome.losses.join(' · ')}</Warning>}
    </>
  );
}

/** Says which choice made way for a newer one. */
export function ReplacedNote({ options }: { options: DownloadOptions }) {
  const { replaced, color, format } = options;
  if (replaced.length === 0 || !color || !format) return null;
  return (
    <Warning>
      {replaced.map(({ label }) => label).join(' and ')} isn't available with this choice. Color and
      format are now {color.label} as {format.label}.
    </Warning>
  );
}

function waitText(retryAfterSeconds: number | undefined) {
  if (!retryAfterSeconds) return 'Try again in a moment.';
  return `Try again in ${retryAfterSeconds} ${retryAfterSeconds === 1 ? 'second' : 'seconds'}.`;
}

const failures: Record<DeliveryProblem['kind'], string> = {
  pending: 'The original is still being checked. Your choices are kept.',
  unavailable: 'Downloading is temporarily unavailable. Your choices are kept.',
  uninspectable: "The original can't be read, so it can't be converted. Download the original.",
  failed: 'Making this version failed. Choose another one, or download the original.',
  unsupported: "This version can't be made. Choose another one, or download the original.",
  missing: 'This wallpaper is no longer available.',
};

export function DownloadFailure({ problem }: { problem: DeliveryProblem }) {
  const temporary = problem.kind === 'pending' || problem.kind === 'unavailable';
  return (
    <p role="alert" className="text-destructive">
      {failures[problem.kind]} {temporary && waitText(problem.retryAfterSeconds)}
    </p>
  );
}
