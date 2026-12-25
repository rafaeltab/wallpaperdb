import { Download } from 'lucide-react';
import { type ReactNode, useEffect } from 'react';
import { Button } from '@/components/ui/button';
import { useOriginalFacts } from '@/features/wallpaper-delivery/adapters/react';
import { onlyNativeSize } from '@/features/wallpaper-details';
import {
  type DownloadOptions,
  downloadOptions,
  formatName,
  type Original,
} from '@/features/wallpaper-download';
import type { DownloadProgress } from '@/features/wallpaper-download/adapters/react';
import type { IdentifiedWallpaperAsset } from '@/lib/graphql/types';
import { DownloadEncoding, type DownloadSelection } from './DownloadEncoding';
import { DownloadFailure, OutcomeNotes, ReplacedNote } from './DownloadNotes';
import { DownloadSizes, sizeText } from './DownloadSizes';
import { type OriginalRead, UnavailableSizes } from './UnavailableSizes';

interface DownloadFormProps {
  asset: IdentifiedWallpaperAsset;
  selection: DownloadSelection;
  onSelect: (selection: DownloadSelection) => void;
  progress: DownloadProgress;
  onDownload: (url: string) => void;
  /** Asks for the Asset's newest capabilities. */
  refresh: () => void;
}

/** The unchanged original is always available, also while nothing else is known about it. */
function chosenDownload(
  { url, capabilities }: IdentifiedWallpaperAsset,
  { target }: DownloadSelection,
  facts: Original | undefined,
  options: DownloadOptions | undefined
) {
  if (target.size) {
    const outcome = options?.outcome(target.size) ?? { kind: 'unsupported' as const };
    if (outcome.kind !== 'available') return { outcome, summary: 'Not available' };
    return {
      outcome,
      url: outcome.url,
      summary: `${sizeText(outcome)} · ${options?.format?.label}`,
    };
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
  progress: DownloadProgress;
  onDownload: (url: string) => void;
  /** What the button downloads. */
  children: ReactNode;
}

function DownloadAction({ url, progress, onDownload, children }: DownloadActionProps) {
  const running = progress.phase === 'running';
  return (
    <div className="flex shrink-0 flex-wrap items-center justify-end gap-3 border-t px-4 py-3 sm:px-5">
      <div role="status" className="min-w-48 flex-1 space-y-1 text-xs">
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
      {progress.phase === 'failed' && (
        <div className="w-full text-xs">
          <DownloadFailure problem={progress.problem} />
        </div>
      )}
    </div>
  );
}

export function DownloadForm(props: DownloadFormProps) {
  const { asset, selection, onSelect, progress, onDownload, refresh } = props;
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
          onSelect={(target) => onSelect({ ...selection, target })}
          original={facts ?? onlyNativeSize(asset.capabilities)}
          outcome={options?.color && options.outcome}
        />
        <UnavailableSizes
          original={original}
          options={options}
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
            onSelect={onSelect}
          />
        )}
      </div>
      <DownloadAction url={chosen.url} progress={progress} onDownload={onDownload}>
        <p className="font-medium tabular-nums">{chosen.summary}</p>
        {options && selection.target.size && <ReplacedNote options={options} />}
        <OutcomeNotes target={selection.target} outcome={chosen.outcome} />
      </DownloadAction>
    </>
  );
}
