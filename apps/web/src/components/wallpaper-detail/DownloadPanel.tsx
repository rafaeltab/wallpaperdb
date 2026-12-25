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

interface DownloadPanelProps {
  asset: IdentifiedWallpaperAsset;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Asks for the Asset's newest capabilities. */
  refresh: () => void;
}

export function DownloadPanel({ asset, open, onOpenChange, refresh }: DownloadPanelProps) {
  const [selection, setSelection] = useState<DownloadSelection>({ target: originalTarget });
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
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/10" />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed inset-x-4 bottom-4 z-50 mx-auto flex max-h-[calc(100dvh-2rem)] max-w-[660px] flex-col rounded-2xl border bg-background shadow-2xl outline-none sm:bottom-16 sm:max-h-[calc(100dvh-5rem)]"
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
