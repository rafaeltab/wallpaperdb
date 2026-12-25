import { Download, Expand, Minimize2 } from 'lucide-react';
import { type ReactNode, useEffect } from 'react';
import { Button } from '@/components/ui/button';
import { useOriginalFacts } from '@/features/wallpaper-delivery/adapters/react';
import { onlyNativeSize } from '@/features/wallpaper-details';
import {
  type DownloadOptions,
  downloadOptions,
  formatName,
  type Original,
  parseCustomSize,
  type SizeOutcome,
  type SizeSpec,
} from '@/features/wallpaper-download';
import type { DownloadProgress } from '@/features/wallpaper-download/adapters/react';
import type { IdentifiedWallpaperAsset } from '@/lib/graphql/types';
import { DownloadEncoding, type DownloadSelection } from './DownloadEncoding';
import { DownloadFailure, OutcomeNotes, ReplacedNote } from './DownloadNotes';
import { customTarget, DownloadSizes, sizeText } from './DownloadSizes';
import { type OriginalRead, UnavailableSizes } from './UnavailableSizes';

interface DownloadFormProps {
  asset: IdentifiedWallpaperAsset;
  selection: DownloadSelection;
  expanded: boolean;
  onToggleExpanded: () => void;
  onSelect: (selection: DownloadSelection) => void;
  progress: DownloadProgress;
  onDownload: (url: string) => void;
  /** Asks for the Asset's newest capabilities. */
  refresh: () => void;
}

interface ChosenDownload {
  readonly requested?: SizeSpec;
  readonly customNote?: string;
  readonly outcome?: SizeOutcome;
  readonly url?: string;
  readonly summary: string;
}

function chosenForSize(requested: SizeSpec, options: DownloadOptions | undefined): ChosenDownload {
  const outcome = options?.outcome(requested) ?? { kind: 'unsupported' as const };
  if (outcome.kind !== 'available') return { requested, outcome, summary: 'Not available' };
  return {
    requested,
    outcome,
    url: outcome.url,
    summary: `${sizeText(outcome)} · ${options?.format?.label}`,
  };
}

/** The unchanged original is always available, also while nothing else is known about it. */
function chosenDownload(
  { url, capabilities }: IdentifiedWallpaperAsset,
  { target, custom }: DownloadSelection,
  facts: Original | undefined,
  options: DownloadOptions | undefined
): ChosenDownload {
  if (target.size) return chosenForSize(target.size, options);
  if (target.id === 'custom') {
    const parsed = parseCustomSize(custom);
    if (parsed.kind === 'empty')
      return { customNote: 'Enter width, height, or both.', summary: 'Custom size' };
    if (parsed.kind === 'invalid')
      return {
        customNote: 'Enter positive whole numbers for width and height.',
        summary: 'Invalid size',
      };
    return chosenForSize(parsed.size, options);
  }
  const size = facts ?? onlyNativeSize(capabilities);
  const described = [size && sizeText(size), facts && formatName(facts.format), 'Unchanged'];
  return { url, summary: described.filter(Boolean).join(' · ') };
}

/** A new upload is first announced as original-only, and Asset adds the rest once it is checked. */
function useCheckedCapabilities(
  { capabilities }: IdentifiedWallpaperAsset,
  { outcome }: OriginalRead,
  refresh: () => void
) {
  const convertible = capabilities.some(({ kind }) => kind === 'QUALIFIED');
  const readiness = outcome?.facts?.readiness;
  useEffect(() => {
    if (!convertible && readiness !== 'original-only') refresh();
  }, [convertible, readiness, refresh]);
}

interface DownloadActionProps {
  url: string | undefined;
  expanded: boolean;
  onToggleExpanded: () => void;
  progress: DownloadProgress;
  onDownload: (url: string) => void;
  /** What the button downloads. */
  children: ReactNode;
}

function DownloadAction({
  url,
  expanded,
  onToggleExpanded,
  progress,
  onDownload,
  children,
}: DownloadActionProps) {
  const running = progress.phase === 'running';
  const ToggleIcon = expanded ? Minimize2 : Expand;
  return (
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t px-4 py-3 sm:px-5">
      <Button variant="ghost" size="sm" aria-expanded={expanded} onClick={onToggleExpanded}>
        <ToggleIcon aria-hidden className="size-3.5" />
        {expanded ? 'Show less' : 'Show more'}
      </Button>
      <div className="flex min-w-48 flex-1 flex-wrap items-center justify-end gap-3">
        <div role="status" className="min-w-40 flex-1 space-y-1 text-right text-xs">
          {children}
          {progress.phase === 'saved' && <p className="text-muted-foreground">Saved.</p>}
        </div>
        <Button
          disabled={!url}
          aria-disabled={running}
          className="aria-disabled:opacity-50"
          onClick={() => {
            if (url) onDownload(url);
          }}
        >
          <Download aria-hidden className="size-4" />
          {running ? 'Preparing…' : 'Download'}
        </Button>
      </div>
      {progress.phase === 'failed' && (
        <div className="w-full text-xs">
          <DownloadFailure problem={progress.problem} />
        </div>
      )}
    </div>
  );
}

const isSingleAxis = (requested: SizeSpec | undefined) =>
  requested !== undefined && (requested.width === undefined || requested.height === undefined);

export function DownloadForm(props: DownloadFormProps) {
  const { asset, selection, expanded, onToggleExpanded, onSelect, progress, onDownload, refresh } =
    props;
  const original = useOriginalFacts(asset.id);
  const facts = original.outcome?.facts;
  const options = facts && downloadOptions(asset, facts, selection);
  const chosen = chosenDownload(asset, selection, facts, options);
  useCheckedCapabilities(asset, original, refresh);

  return (
    <>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4 sm:px-5">
        <DownloadSizes
          selected={selection.target}
          expanded={expanded}
          custom={selection.custom}
          onSelect={(target) => onSelect({ ...selection, target })}
          onCustomChange={(custom) => onSelect({ ...selection, target: customTarget, custom })}
          original={facts ?? onlyNativeSize(asset.capabilities)}
          availability={options?.color && options.sizeAvailability}
        />
        <UnavailableSizes
          original={original}
          options={options}
          expanded={expanded}
          retry={() => {
            original.retry();
            refresh();
          }}
        />
        {facts && options?.color && (
          <DownloadEncoding
            facts={facts}
            options={options}
            selection={selection}
            expanded={expanded}
            singleAxis={isSingleAxis(chosen.requested)}
            onSelect={onSelect}
          />
        )}
      </div>
      <DownloadAction
        url={chosen.url}
        expanded={expanded}
        onToggleExpanded={onToggleExpanded}
        progress={progress}
        onDownload={onDownload}
      >
        <p className="font-medium tabular-nums">{chosen.summary}</p>
        {options && selection.target.id !== 'original' && <ReplacedNote options={options} />}
        <OutcomeNotes
          requested={chosen.requested}
          customNote={chosen.customNote}
          outcome={chosen.outcome}
          options={options}
        />
      </DownloadAction>
    </>
  );
}
