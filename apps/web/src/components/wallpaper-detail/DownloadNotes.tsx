import type { ReactNode } from 'react';
import type { DeliveryProblem } from '@/features/wallpaper-delivery';
import {
  type DownloadOptions,
  type FitMode,
  fitName,
  type RefusalReason,
  type SizeOutcome,
  type SizeSpec,
} from '@/features/wallpaper-download';
import { sizeText } from './DownloadSizes';

function Warning({ children }: { children: ReactNode }) {
  return <p className="text-amber-700 dark:text-amber-400">{children}</p>;
}

function requestedLabel(size: SizeSpec | undefined) {
  if (!size) return 'This size';
  if (size.width !== undefined && size.height !== undefined) return sizeText(size);
  return size.width !== undefined ? `${size.width} px wide` : `${size.height} px tall`;
}

function reshapedNote(
  fit: FitMode | undefined,
  requested: SizeSpec | undefined,
  output: { readonly width: number; readonly height: number }
) {
  if (fit === 'contain')
    return `This shape differs from the original. The picture will be padded to ${sizeText(output)}.`;
  if (fit === 'cover')
    return `This shape differs from the original. The picture will be cropped to ${sizeText(output)}.`;
  if (fit === 'fill')
    return `This shape differs from the original. The picture will be stretched to ${sizeText(output)}.`;
  return `This shape differs from the original. The whole picture fits inside ${requestedLabel(requested)}, without cropping or stretching.`;
}

function refusalNote(
  outcome: Exclude<SizeOutcome, { readonly kind: 'available' }>,
  requested: SizeSpec | undefined,
  options: DownloadOptions | undefined
) {
  if (outcome.kind === 'enlarges') {
    const largest = options?.largest;
    return `${requestedLabel(requested)} isn't available in this color and format.${
      largest ? ` This picture is ${sizeText(largest)}, and it is never enlarged.` : ''
    }`;
  }
  if (outcome.reason === 'limits' && outcome.limits) {
    const { maxWidth, maxHeight, maxPixels } = outcome.limits;
    return `Exceeds the limit of ${maxWidth} × ${maxHeight} (max ${maxPixels.toLocaleString('en-US')} pixels). Choose a smaller size.`;
  }
  const byReason: Partial<Record<RefusalReason, string>> = {
    fit: `${fitName(options?.fit ?? 'inside')} isn't available in this color and format. Choose another fit, color or format.`,
    depth:
      "Selected color depth isn't available in this color and format. Choose Automatic depth or another format.",
    motion:
      "Animation isn't available in this color and format. Choose Still frame or another format.",
    transparency:
      "This transparency option isn't available in this color and format. Choose another transparency option or format.",
    padding:
      "Transparent padding isn't available in this format. Choose a padding color or another format.",
    'background-color': 'Use a 6-digit hex color, such as #ffffff.',
    'background-gamut': 'Only #000000 and #ffffff are supported in this color gamut.',
    'padding-color': 'Use a 6-digit hex color, such as #000000.',
    'padding-gamut': 'Only #000000 and #ffffff are supported in this color gamut.',
  };
  return (
    (outcome.reason && byReason[outcome.reason]) ??
    `${requestedLabel(requested)} isn't available in this color and format. Choose another size, color or format.`
  );
}

/** What the chosen size and customization options do to the picture. */
export function OutcomeNotes({
  requested,
  customNote,
  outcome,
  options,
}: {
  requested?: SizeSpec;
  customNote?: string;
  outcome?: SizeOutcome;
  options?: DownloadOptions;
}) {
  if (customNote) return <Warning>{customNote}</Warning>;
  if (!requested || !outcome) return null;
  if (outcome.kind !== 'available')
    return <Warning>{refusalNote(outcome, requested, options)}</Warning>;
  return (
    <>
      {outcome.reshaped && <Warning>{reshapedNote(outcome.fit, requested, outcome)}</Warning>}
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
