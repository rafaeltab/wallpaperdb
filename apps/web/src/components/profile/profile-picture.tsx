import { pictureGeneration, showsCurrentPicture } from '@/components/profile/reused-picture';
import {
  isPictureAsset,
  profileInitials,
  profileFallbackColor,
  projectionRetryDelay,
  profilePictureImage,
  resolveProfilePicture,
  type ProfilePictureSlot,
} from '@/features/public-profile';
import { cn } from '@/lib/utils';
import { useEffect, useState } from 'react';
import { LoaderCircle } from 'lucide-react';
import { createPortal } from 'react-dom';
import { useOwnerProfile } from '@/hooks/use-owner-profile';
import type { Profile as OwnerProfile } from '@/lib/api/user';
import type { Profile } from '@/lib/graphql/types';

const slotClassNames: Record<ProfilePictureSlot, string> = {
  profile: 'size-24 border-4 border-card text-2xl font-bold shadow-sm sm:size-28 sm:text-3xl',
  menu: 'size-6 text-xs font-medium',
  filter: 'size-10 text-sm font-semibold',
  contributor: 'size-12 text-sm font-bold',
};

interface ProfilePictureProps {
  profile:
    | Pick<Profile, 'id' | 'displayName' | 'picture' | 'version'>
    | Pick<OwnerProfile, 'id' | 'displayName' | 'pictureAssetId'>;
  slot?: ProfilePictureSlot;
}

export function ProfilePicture({ profile, slot = 'profile' }: ProfilePictureProps) {
  const { profile: cachedOwner, refreshedAt } = useOwnerProfile(profile.id);
  const resolved = resolveProfilePicture(profile, cachedOwner);
  const publicVersion = 'version' in profile ? profile.version : 0;
  return (
    <ProfilePictureLoad
      key={`${profile.id}:${resolved.pictureId ?? ''}:${refreshedAt}:${publicVersion}`}
      profile={resolved}
      slot={slot}
      refreshedAt={refreshedAt}
    />
  );
}

/** A browser that selects another width blanks the image and reports no failed load. */
function watchSelectedWidth(image: HTMLImageElement, reload: () => void) {
  let frame = 0;
  const check = () => {
    window.cancelAnimationFrame(frame);
    // The browser selects the width after its resize event, before the next frame.
    frame = window.requestAnimationFrame(() => {
      if (!image.complete || image.naturalWidth === 0) reload();
    });
  };
  window.addEventListener('resize', check);
  return () => {
    window.cancelAnimationFrame(frame);
    window.removeEventListener('resize', check);
  };
}

type PictureStatus = 'loading' | 'waiting' | 'ready' | 'unavailable';

function usePictureLoad(pictureId: string | null) {
  const [status, setStatus] = useState<PictureStatus>('loading');
  const [retries, setRetries] = useState(0);
  const [element, setElement] = useState(() => ({ reloads: 0, generation: pictureGeneration() }));
  const pending = Boolean(pictureId) && (status === 'loading' || status === 'waiting');

  useEffect(() => {
    const delay = projectionRetryDelay(retries, false);
    if (status !== 'waiting' || delay === undefined) return;
    const timeout = window.setTimeout(() => {
      setRetries((count) => count + 1);
      setStatus((current) => (current === 'waiting' ? 'loading' : current));
    }, delay);
    return () => window.clearTimeout(timeout);
  }, [status, retries]);

  useEffect(() => {
    if (!pending) return;
    const timeout = window.setTimeout(() => setStatus('unavailable'), 15000);
    return () => window.clearTimeout(timeout);
  }, [pending]);

  useEffect(() => {
    if (!pictureId || status !== 'unavailable') return;
    const retry = () => {
      setRetries(0);
      setStatus('loading');
    };
    const visible = () => {
      if (document.visibilityState === 'visible') retry();
    };
    window.addEventListener('focus', retry);
    window.addEventListener('online', retry);
    document.addEventListener('visibilitychange', visible);
    return () => {
      window.removeEventListener('focus', retry);
      window.removeEventListener('online', retry);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [status, pictureId]);

  return {
    status,
    /** Changes when the picture needs a new image element. */
    element,
    decoded: () => setStatus((current) => (current === 'loading' ? 'ready' : current)),
    failed: () =>
      setStatus((current) =>
        current === 'loading'
          ? projectionRetryDelay(retries, false) === undefined
            ? 'unavailable'
            : 'waiting'
          : current
      ),
    reload: () => {
      setElement(({ reloads }) => ({ reloads: reloads + 1, generation: pictureGeneration() }));
      setRetries(0);
      setStatus('loading');
    },
  };
}

function ProfilePictureLoad({
  profile,
  slot,
  refreshedAt,
}: {
  profile: ReturnType<typeof resolveProfilePicture>;
  slot: ProfilePictureSlot;
  refreshedAt: number;
}) {
  const { pictureId } = profile;
  const pictureClassName = cn(
    'flex shrink-0 items-center justify-center rounded-full text-white',
    slotClassNames[slot]
  );
  const { status, element, decoded, failed, reload } = usePictureLoad(pictureId);
  const accessibleName = `${profile.displayName}'s profile picture`;

  if (pictureId && status !== 'unavailable') {
    const ready = status === 'ready';
    const image = (
      <img
        key={element.reloads}
        ref={(image) => {
          if (!image) return;
          if (ready) return watchSelectedWidth(image, reload);
          let active = true;
          const loaded = () => {
            void image
              .decode()
              .then(
                () =>
                  !isPictureAsset(pictureId) || showsCurrentPicture(image.currentSrc, refreshedAt)
              )
              .then(
                (current) => {
                  if (!active) return;
                  if (current) decoded();
                  else reload();
                },
                () => {
                  if (active) failed();
                }
              );
          };
          if (image.complete && image.naturalWidth > 0) loaded();
          else image.addEventListener('load', loaded, { once: true });
          return () => {
            active = false;
            image.removeEventListener('load', loaded);
          };
        }}
        className={cn(
          'absolute inset-0 size-full rounded-full object-cover',
          !ready && 'opacity-0'
        )}
        {...profilePictureImage(
          pictureId,
          slot,
          import.meta.env.VITE_ASSET_URL || '/asset',
          element.generation
        )}
        alt={accessibleName}
        aria-hidden="true"
        onError={failed}
      />
    );
    return (
      <>
        <div
          role="img"
          aria-label={accessibleName}
          className={cn(pictureClassName, 'relative', !ready && 'bg-muted')}
        >
          {(status === 'loading' || ready) && image}
          {!ready && (
            <LoaderCircle
              aria-hidden="true"
              className="size-[40%] max-h-6 max-w-6 animate-spin text-muted-foreground motion-reduce:animate-none"
            />
          )}
        </div>
        {/* Keep the live status outside image roles and enclosing controls' accessible names. */}
        {!ready &&
          createPortal(
            <output aria-live="polite" className="sr-only">
              Loading profile picture
            </output>,
            document.body
          )}
      </>
    );
  }

  return <GeneratedAvatar profile={profile} className={pictureClassName} />;
}

function GeneratedAvatar({
  profile,
  className,
}: {
  profile: ReturnType<typeof resolveProfilePicture>;
  className: string;
}) {
  return (
    <div
      role="img"
      aria-label={`${profile.displayName}'s profile picture`}
      aria-description={profile.pictureId ? 'Profile picture unavailable' : undefined}
      className={className}
      style={{ backgroundColor: profileFallbackColor(profile.id) }}
    >
      {profileInitials(profile.displayName)}
    </div>
  );
}
