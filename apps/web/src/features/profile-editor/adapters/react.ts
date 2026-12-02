import { notificationsDependencies } from '#src/dependencies/notifications.js';
import { userProfileDependencies } from '#src/lib/api/user.js';
import { env } from '#src/env.js';
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';

import { useOwnerProfileMutation } from '#src/features/profile-management/adapters/query.js';
import { type Profile, UserApiError } from '#src/lib/api/user.js';
import { positiveIntegerEnv } from '#src/lib/runtime-config.js';
import {
  createProfileEditor,
  type EditableProfile,
  type ProfileDraft,
  type ProfileField,
  type SaveResult,
} from '../index.js';

function editableProfile(profile: Profile): EditableProfile {
  return {
    ...profile,
    lastHandleChangedAt: profile.lastHandleChangedAt
      ? Date.parse(profile.lastHandleChangedAt)
      : null,
  };
}

export function useProfileEditor(
  field: ProfileField,
  profile: Profile,
  tokenProvider: () => Promise<string | null>
) {
  const { mutation, refresh, availability } = useOwnerProfileMutation(
    profile.id,
    (command: ProfileDraft) => {
      const options = {
        expectedVersion: command.baseVersion,
        expectedProfileId: profile.id,
        tokenProvider,
      };
      return field === 'handle'
        ? userProfileDependencies.userApi.updateHandle({ ...options, handle: command.value })
        : userProfileDependencies.userApi.updateProfile({ ...options, [field]: command.value });
    }
  );
  const initial = useMemo(() => editableProfile(profile), [profile]);
  const latest = useRef({ mutation, refresh, initial });
  latest.current = { mutation, refresh, initial };
  const editor = useMemo(
    () =>
      createProfileEditor(
        {
          field,
          profile: latest.current.initial,
          displayNameMaxLength: positiveIntegerEnv(
            env.VITE_PROFILE_DISPLAY_NAME_MAX_LENGTH,
            80
          ),
        },
        {
          availability,
          async save(command): Promise<SaveResult> {
            const { mutation } = latest.current;
            try {
              const updated = await mutation.mutateAsync(command);
              return { success: true, profile: editableProfile(updated) };
            } catch (cause) {
              return {
                success: false,
                error: {
                  message:
                    cause instanceof Error
                      ? cause.message
                      : `Unable to save ${field === 'handle' ? 'profile handle' : field === 'displayName' ? 'display name' : 'biography'}.`,
                  versionConflict:
                    cause instanceof UserApiError &&
                    Boolean(cause.type?.endsWith('/profile-version-conflict')),
                  nextHandleChangeAt:
                    cause instanceof UserApiError && cause.nextHandleChangeAt
                      ? Date.parse(cause.nextHandleChangeAt)
                      : undefined,
                },
              };
            }
          },
          async refresh() {
            return editableProfile(await latest.current.refresh());
          },
          notify: ({ kind, message, description }) => {
            if (kind === 'success') notificationsDependencies.toast.success(message);
            else if (description) notificationsDependencies.toast.error(message, { description });
            else notificationsDependencies.toast.error(message);
          },
          clock: {
            now: () => Date.now(),
            schedule(delay, callback) {
              const timer = setTimeout(callback, delay);
              return () => clearTimeout(timer);
            },
          },
        }
      ),
    [field, availability]
  );
  const state = useSyncExternalStore(editor.subscribe, editor.getSnapshot, editor.getSnapshot);
  useEffect(() => editor.activate(), [editor]);
  useEffect(() => editor.receiveProfile(initial), [editor, initial]);
  return { editor, state };
}
