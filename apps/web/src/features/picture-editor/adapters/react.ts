import { notificationsDependencies } from '#src/dependencies/notifications.js';
import { userProfileDependencies } from '#src/lib/api/user.js';
import { pictureBrowserDependencies } from '#src/features/picture-editor/adapters/browser.js';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';

import {
  profileQueryKey,
  useOwnerProfileMutation,
} from '#src/features/profile-management/adapters/query.js';
import { type Profile, UserApiError } from '#src/lib/api/user.js';
import { createPictureEditor, type PictureCommand, type PictureSaveResult } from '../index.js';

/** Public React adapter for the Profile picture editing workflow and browser resources. */
export function usePictureEditor(profile: Profile, tokenProvider: () => Promise<string | null>) {
  const { mutation, refresh, availability, ownership, refreshing, writing } =
    useOwnerProfileMutation(profile.id, (command: PictureCommand<Blob>) => {
      const options = {
        expectedVersion: command.expectedVersion,
        expectedProfileId: profile.id,
        tokenProvider,
      };
      return command.action === 'upload'
        ? userProfileDependencies.userApi.uploadPicture({
            ...options,
            picture: new File([command.picture], 'profile-picture.webp', { type: 'image/webp' }),
          })
        : userProfileDependencies.userApi.removePicture(options);
    });
  const latest = useRef({ mutation, refresh, profile });
  latest.current = { mutation, refresh, profile };
  const editor = useMemo(
    () =>
      createPictureEditor<File, Blob>(
        {
          version: latest.current.profile.version,
          limits: latest.current.profile.pictureUploadLimits,
        },
        {
          createOperation: () => new AbortController(),
          availability,
          ownership,
          async save(command): Promise<PictureSaveResult> {
            try {
              await latest.current.mutation.mutateAsync(command);
              return { success: true };
            } catch (cause) {
              return {
                success: false,
                error: {
                  message:
                    cause instanceof Error
                      ? cause.message
                      : 'Unable to save this picture. Try again.',
                  versionConflict:
                    cause instanceof UserApiError &&
                    Boolean(
                      cause.type?.endsWith('/profile-version-conflict') ||
                        cause.type?.endsWith('/profile-version-conflict.md')
                    ),
                },
              };
            }
          },
          refresh: () => latest.current.refresh(),
          notify: (message) => notificationsDependencies.toast.success(message),
          openSource: pictureBrowserDependencies.openPictureSource,
          previews: {
            create: (preview) => URL.createObjectURL(preview),
            release: (url) => URL.revokeObjectURL(url),
          },
        }
      ),
    [availability, ownership]
  );
  const state = useSyncExternalStore(editor.subscribe, editor.getSnapshot, editor.getSnapshot);
  useEffect(() => editor.activate(), [editor]);
  useEffect(
    () => editor.receiveProfile({ version: profile.version, limits: profile.pictureUploadLimits }),
    [editor, profile]
  );
  const policyQuery = useQuery({
    queryKey: [...profileQueryKey(profile.id), 'picture-policy'],
    queryFn: ({ signal }) => userProfileDependencies.userApi.picturePolicy({ signal, tokenProvider }),
    enabled: state.open,
    retry: false,
  });
  const policy = policyQuery.data;
  const policyReady = Boolean(policy) && !policyQuery.isError && !policyQuery.isFetching;
  return {
    editor,
    state,
    policyQuery,
    policy,
    policyReady,
    refreshing,
    writing,
    saving: mutation.isPending,
  };
}
