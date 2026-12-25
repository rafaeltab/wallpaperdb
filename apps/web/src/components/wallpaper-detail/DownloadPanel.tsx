import { Download, X } from 'lucide-react';
import { Dialog } from 'radix-ui';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { useDownload } from '@/features/wallpaper-download/adapters/react';
import type { IdentifiedWallpaperAsset } from '@/lib/graphql/types';
import type { DownloadSelection } from './DownloadEncoding';
import { DownloadForm } from './DownloadForm';
import { originalTarget } from './DownloadSizes';
import './download-panel.css';

interface DownloadPanelProps {
  asset: IdentifiedWallpaperAsset;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Asks for the Asset's newest capabilities. */
  refresh: () => void;
}

const initialSelection: DownloadSelection = {
  target: originalTarget,
  custom: { width: '', height: '' },
};

export function DownloadPanel({ asset, open, onOpenChange, refresh }: DownloadPanelProps) {
  const [selection, setSelection] = useState<DownloadSelection>(initialSelection);
  const [expanded, setExpanded] = useState(false);
  const { progress, start, reset } = useDownload();

  const [submitted, setSubmitted] = useState<DownloadSelection>();

  // The panel only shows how a download ended beside the choices it was started with.
  const shown = open && submitted === selection;
  const unseen = progress.phase === 'failed' && !shown;
  useEffect(() => {
    if (unseen) toast.error('Failed to download wallpaper');
  }, [unseen]);

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        reset();
        if (!next) setExpanded(false);
        onOpenChange(next);
      }}
    >
      <Dialog.Trigger asChild>
        <Button>
          <Download aria-hidden className="mr-2 h-4 w-4" />
          Download
        </Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="download-panel-backdrop" data-expanded={expanded} />
        <Dialog.Content
          aria-describedby={undefined}
          data-expanded={expanded}
          className="download-panel-content rounded-2xl border bg-background shadow-2xl outline-none"
        >
          <div className="flex shrink-0 items-center justify-between border-b px-4 py-2 sm:px-5">
            <Dialog.Title className="text-sm font-semibold">Download</Dialog.Title>
            <Dialog.Close asChild>
              <Button variant="ghost" size="icon" aria-label="Close download">
                <X aria-hidden className="size-4" />
              </Button>
            </Dialog.Close>
          </div>
          <DownloadForm
            asset={asset}
            selection={selection}
            expanded={expanded}
            onToggleExpanded={() => setExpanded((current) => !current)}
            onSelect={(next) => {
              reset();
              setSelection(next);
            }}
            progress={shown || progress.phase === 'running' ? progress : { phase: 'idle' }}
            onDownload={async (url) => {
              if (progress.phase === 'running') return;
              setSubmitted(selection);
              const problem = await start(url);
              if (problem?.kind === 'unsupported') refresh();
            }}
            refresh={refresh}
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
