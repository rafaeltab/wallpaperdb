import { Check, CircleAlert, Copy, Image, Loader2, Send } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  copiesText,
  type ErasureReceipt,
  type ErasureStep,
  erasureSteps,
  receiptLifetime,
  summaryText,
} from '@/features/account-erasure';
import { homeUrl, receiptUrl } from '@/features/account-erasure/adapters/location';
import { useErasureReceipt } from '@/features/account-erasure/adapters/react';

/** Runs in a document without Clerk, so its links must load a new document. */
export function ErasureReceiptPage({ receiptToken }: { receiptToken: string }) {
  const { reading, failed, checking, retry } = useErasureReceipt(receiptToken);
  useEffect(() => {
    document.title = 'Deletion receipt | WallpaperDB';
  }, []);
  return (
    <div className="mx-auto w-full max-w-2xl space-y-6 px-4 py-8 sm:py-12">
      <a href={homeUrl()} className="inline-flex items-center gap-2">
        <Image className="size-6 text-primary" />
        <span className="text-xl font-bold">WallpaperDB</span>
      </a>
      <h1 className="text-2xl font-semibold">Deletion receipt</h1>
      {reading?.kind === 'unavailable' ? (
        <Unavailable />
      ) : (
        <>
          <KeepLink receiptToken={receiptToken} />
          {failed && (
            <Alert>
              <CircleAlert />
              <AlertTitle>We can't check the progress right now</AlertTitle>
              <AlertDescription>
                This is a temporary problem with this page. It doesn't stop the deletion, and your
                link stays the same. We keep trying.
                <Button
                  variant="outline"
                  size="sm"
                  className="mt-3 flex"
                  disabled={checking}
                  onClick={retry}
                >
                  Try again
                </Button>
              </AlertDescription>
            </Alert>
          )}
          {reading && <Progress receipt={reading.receipt} stale={failed} />}
          {!reading && !failed && (
            <output className="flex min-h-48 items-center justify-center" aria-label="Loading">
              <Loader2 className="size-5 animate-spin text-muted-foreground" />
            </output>
          )}
        </>
      )}
    </div>
  );
}

function Unavailable() {
  return (
    <section className="space-y-3 text-sm">
      <h2 className="text-lg font-medium">This receipt isn't available</h2>
      <p>
        The link may be incomplete or wrong, or its receipt may have expired. We can't tell which.
        Check that you opened the whole link.
      </p>
      <p className="text-muted-foreground">
        This page says nothing about whether a deletion was requested or completed.
      </p>
    </section>
  );
}

function KeepLink({ receiptToken }: { receiptToken: string }) {
  const url = receiptUrl(receiptToken);
  const [copied, setCopied] = useState<boolean | null>(null);
  const inputId = useId();
  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      // Browsers without a secure origin have no clipboard.
      setCopied(false);
    }
  }
  return (
    <section className="space-y-3 rounded-xl border bg-muted/40 p-5 text-sm">
      <label htmlFor={inputId} className="block text-base font-medium">
        Keep this link
      </label>
      <p>
        It's the only way back to this page, and we can't send it to you again. Anyone who has it
        can see this progress, so keep it private.
      </p>
      <div className="flex gap-2">
        <Input
          id={inputId}
          readOnly
          value={url}
          onFocus={(event) => event.target.select()}
          className="bg-background"
        />
        <Button variant="outline" onClick={() => void copy()}>
          {copied ? <Check /> : <Copy />}
          Copy link
        </Button>
      </div>
      <p role="status" className="text-muted-foreground empty:hidden">
        {copied === true && 'Link copied. Save it somewhere safe.'}
        {copied === false && "The link couldn't be copied. Select it and copy it yourself."}
      </p>
      <p className="text-muted-foreground">{receiptLifetime}</p>
    </section>
  );
}

function Progress({ receipt, stale }: { receipt: ErasureReceipt; stale: boolean }) {
  const { title, detail } = summaryText(receipt);
  const expiryDate =
    receipt.copiesExpireAt &&
    new Date(receipt.copiesExpireAt).toLocaleDateString('en-GB', {
      dateStyle: 'long',
      timeZone: 'UTC',
    });
  return (
    <>
      <section className="space-y-4">
        <div role="status">
          <h2 className="text-lg font-medium">{title}</h2>
          <p className="text-sm text-muted-foreground">
            {stale ? 'This is what we last knew.' : detail}
          </p>
        </div>
        <ul aria-label="Progress" className="divide-y rounded-xl border">
          {erasureSteps(receipt).map((step) => (
            <Step key={step.name} step={step} />
          ))}
        </ul>
      </section>
      <section className="space-y-1 text-sm">
        <h2 className="text-base font-medium">Remaining copies</h2>
        <p className="text-muted-foreground">{copiesText(expiryDate)}</p>
      </section>
    </>
  );
}

function StepIcon({ progress }: { progress: ErasureStep['progress'] }) {
  if (progress === 'confirmed') return <Check className="size-4 text-primary" aria-hidden />;
  if (progress === 'requested')
    return <Send className="size-4 text-muted-foreground" aria-hidden />;
  return <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden />;
}

function Step({ step }: { step: ErasureStep }) {
  return (
    <li className="flex items-start justify-between gap-4 px-5 py-4 text-sm">
      <div>
        <span className="font-medium">{step.name}</span>
        {step.detail && <p className="mt-1 text-muted-foreground">{step.detail}</p>}
      </div>
      <span className="flex shrink-0 items-center gap-1.5">
        <StepIcon progress={step.progress} />
        {step.state}
      </span>
    </li>
  );
}
