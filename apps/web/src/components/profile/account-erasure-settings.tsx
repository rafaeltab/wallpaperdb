import { Loader2 } from 'lucide-react';
import { useId, useState } from 'react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { confirmationPhrase, type ErasureOutcome, isConfirmed } from '@/features/account-erasure';
import { receiptUrl } from '@/features/account-erasure/adapters/location';
import {
  useErasureRequest,
  useUnresolvedErasureOwner,
} from '@/features/account-erasure/adapters/react';

interface AccountErasureSettingsProps {
  userId: string | null;
  tokenProvider: () => Promise<string | null>;
}

/** The erasure ends the session, so its outcome stays visible after the User is signed out. */
export function AccountErasureSettings({ userId, tokenProvider }: AccountErasureSettingsProps) {
  const unresolvedOwnerId = useUnresolvedErasureOwner();
  const [ownerId, setOwnerId] = useState(userId ?? unresolvedOwnerId);
  if (userId && userId !== ownerId) setOwnerId(userId);
  if (!ownerId) return null;
  return (
    <AccountErasure
      key={ownerId}
      ownerId={ownerId}
      signedIn={userId === ownerId}
      tokenProvider={tokenProvider}
    />
  );
}

function AccountErasure({
  ownerId,
  signedIn,
  tokenProvider,
}: {
  ownerId: string;
  signedIn: boolean;
  tokenProvider: () => Promise<string | null>;
}) {
  const { pending, outcome, submit } = useErasureRequest(ownerId, signedIn, tokenProvider);
  const [open, setOpen] = useState(false);
  const headingId = useId();
  if (!signedIn && !pending && !outcome) return null;

  return (
    <section
      aria-labelledby={headingId}
      className="mx-auto w-full max-w-5xl px-4 pb-12 sm:px-6 lg:px-8"
    >
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-destructive/30 p-6">
        <div>
          <h2 id={headingId} className="font-medium">
            Delete account
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Permanently delete your account, your Profile and the Wallpapers you contributed.
          </p>
        </div>
        <AlertDialog open={open} onOpenChange={(next) => (next || !pending) && setOpen(next)}>
          <AlertDialogTrigger asChild>
            <Button variant="destructive">Delete account</Button>
          </AlertDialogTrigger>
          <AlertDialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
            {outcome?.kind === 'accepted' ? (
              <Accepted receiptToken={outcome.receiptToken} />
            ) : (
              <Confirmation pending={pending} outcome={outcome} submit={submit} />
            )}
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </section>
  );
}

function Confirmation({
  pending,
  outcome,
  submit,
}: {
  pending: boolean;
  outcome: ErasureOutcome | null;
  submit: () => void;
}) {
  const [typed, setTyped] = useState('');
  const inputId = useId();
  const confirmed = isConfirmed(typed);
  return (
    <form
      className="grid gap-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (confirmed) submit();
      }}
    >
      <AlertDialogHeader>
        <AlertDialogTitle>Delete your account?</AlertDialogTitle>
        <AlertDialogDescription>
          This can't be undone, by you or by us. It starts as soon as you confirm.
        </AlertDialogDescription>
      </AlertDialogHeader>
      <div className="space-y-3 text-sm">
        <p>We delete:</p>
        <ul className="list-disc space-y-1 pl-5">
          <li>your Profile, with your name, Handles, Biography and picture</li>
          <li>
            every Wallpaper you contributed. Its image files stop being available, and storage
            removes them later
          </li>
          <li>your sign-in account, which signs you out everywhere</li>
        </ul>
        <p>
          <strong className="font-medium">Keep the link you get next.</strong> It opens a page that
          shows the progress without signing in. If you lose it, we can't give you access again
          after your account is gone.
        </p>
      </div>
      <div className="grid gap-2">
        <Label htmlFor={inputId}>Type “{confirmationPhrase}” to confirm</Label>
        <Input
          id={inputId}
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
          disabled={pending}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
        />
      </div>
      {outcome && !pending && <Problem outcome={outcome} />}
      <AlertDialogFooter>
        <AlertDialogCancel type="button" disabled={pending}>
          Cancel
        </AlertDialogCancel>
        <Button type="submit" variant="destructive" disabled={!confirmed || pending}>
          {pending && <Loader2 className="animate-spin" />}
          {pending ? 'Starting deletion…' : 'Delete my account'}
        </Button>
      </AlertDialogFooter>
    </form>
  );
}

function problemText(outcome: ErasureOutcome): { title: string; detail: string } {
  const signedOut = outcome.kind === 'signed-out';
  const mayHaveStarted = outcome.kind !== 'accepted' && outcome.mayHaveStarted;
  if (signedOut && mayHaveStarted)
    return {
      title: "You're signed out",
      detail:
        'The deletion has probably started, but its link never reached you. Try signing in: if that works, ask for the deletion again to get a new link. If it doesn’t, your account is gone and its progress can no longer be shown.',
    };
  if (signedOut)
    return {
      title: 'Your session has ended',
      detail: 'Nothing was deleted by this request. Sign in again to delete your account.',
    };
  if (mayHaveStarted)
    return {
      title: "We couldn't confirm the deletion",
      detail:
        'It may have started. Try again now: that gives you a link for the same deletion, and you may be signed out soon.',
    };
  return {
    title: "We couldn't send your request",
    detail: 'Nothing was deleted by this request. Check your connection and try again.',
  };
}

function Problem({ outcome }: { outcome: ErasureOutcome }) {
  const { title, detail } = problemText(outcome);
  return (
    <Alert variant="destructive">
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>{detail}</AlertDescription>
    </Alert>
  );
}

/** Usually visible for a moment only. It keeps the link reachable if the receipt doesn't open. */
function Accepted({ receiptToken }: { receiptToken: string }) {
  const url = receiptUrl(receiptToken);
  return (
    <>
      <AlertDialogHeader>
        <AlertDialogTitle>Your account is being deleted</AlertDialogTitle>
        <AlertDialogDescription>
          Opening your deletion receipt. If it doesn't open, use this link and keep it.
        </AlertDialogDescription>
      </AlertDialogHeader>
      <a className="break-all text-sm underline underline-offset-4" href={url}>
        {url}
      </a>
    </>
  );
}
