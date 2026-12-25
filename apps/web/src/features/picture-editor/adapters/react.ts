import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { toast } from 'sonner';
import {
  profileQueryKey,
  useOwnerProfileMutation,
} from '@/features/profile-management/adapters/query';
import { isPictureAsset } from '@/features/public-profile';
import { type Profile, UserApiError, userApi } from '@/lib/api/user';
import {
  createPictureEditor,
  type PictureCommand,
  PictureSaveError,
  type PictureSaveResult,
} from '../index';
import { openHdrPictureSource, openPictureSource } from './browser';
import { recognizePicture } from './recognition';
import { pictureStorage } from './storage';

type TokenProvider = () => Promise<string | null>;

function changedElsewhere(cause: unknown): boolean {
  if (cause instanceof PictureSaveError)
    return cause.kind === 'conflict' || cause.kind === 'missing';
  return (
    cause instanceof UserApiError &&
    Boolean(
      cause.type?.endsWith('/profile-version-conflict') ||
        cause.type?.endsWith('/profile-version-conflict.md')
    )
  );
}

/** The Asset a new picture replaces. Null when saving attaches a new Asset. */
function pictureAssetOptions(profile: Profile, tokenProvider: TokenProvider) {
  const assetId =
    profile.pictureAssetId && isPictureAsset(profile.pictureAssetId)
      ? profile.pictureAssetId
      : null;
  return {
    queryKey: [...profileQueryKey(profile.id), 'picture-asset', assetId],
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      assetId ? pictureStorage.asset(assetId, { signal, tokenProvider }) : null,
    // An older revision would report a conflict that does not exist.
    staleTime: 0,
    retry: false,
  };
}

/** Public React adapter for the Profile picture editing workflow and browser resources. */
export function usePictureEditor(profile: Profile, tokenProvider: TokenProvider) {
  const client = useQueryClient();
  const { mutation, refresh, availability, ownership, refreshing, writing } =
    useOwnerProfileMutation(
      profile.id,
      ({
        command,
        ...operation
      }: {
        command: PictureCommand<Blob>;
        signal: AbortSignal;
        onCommit: () => void;
      }) =>
        command.action === 'upload'
          ? pictureStorage.save({ ...command, ...operation, profile, tokenProvider })
          : userApi.removePicture({
              expectedVersion: command.expectedVersion,
              expectedProfileId: profile.id,
              tokenProvider,
            })
    );
  const policyQueryKey = [...profileQueryKey(profile.id), 'picture-policy'];
  const latest = useRef({ mutation, refresh, profile, tokenProvider, policyQueryKey });
  latest.current = { mutation, refresh, profile, tokenProvider, policyQueryKey };
  const editor = useMemo(
    () =>
      createPictureEditor<File, Blob>(
        {
          version: latest.current.profile.version,
          asset: null,
          limits: latest.current.profile.pictureUploadLimits,
        },
        {
          createOperation: () => new AbortController(),
          availability,
          ownership,
          async save(command, operation): Promise<PictureSaveResult> {
            try {
              await latest.current.mutation.mutateAsync({ command, ...operation });
              return { success: true };
            } catch (cause) {
              if (operation.signal.aborted) return { success: false, cancelled: true };
              if (cause instanceof PictureSaveError && cause.kind === 'rejected')
                void client.invalidateQueries({ queryKey: latest.current.policyQueryKey });
              return {
                success: false,
                error: {
                  message:
                    cause instanceof Error
                      ? cause.message
                      : 'Unable to save this picture. Try again.',
                  versionConflict: changedElsewhere(cause),
                },
              };
            }
          },
          async refresh() {
            const updated = await latest.current.refresh();
            const asset = client.fetchQuery(
              pictureAssetOptions(updated, latest.current.tokenProvider)
            );
            // Without an edit, nothing waits for this read. The editor shows its failure itself.
            asset.catch(() => undefined);
            return { version: updated.version, asset };
          },
          notify: (message) => toast.success(message),
          recognize: recognizePicture,
          openSource: openPictureSource,
          openHdrSource: openHdrPictureSource,
          previews: {
            create: (preview) => URL.createObjectURL(preview),
            release: (url) => URL.revokeObjectURL(url),
          },
        }
      ),
    [availability, ownership, client]
  );
  const state = useSyncExternalStore(editor.subscribe, editor.getSnapshot, editor.getSnapshot);
  useEffect(() => editor.activate(), [editor]);
  const policyQuery = useQuery({
    queryKey: policyQueryKey,
    queryFn: ({ signal }) => pictureStorage.policy({ signal, tokenProvider }),
    enabled: state.open,
    staleTime: 0,
    retry: false,
  });
  const assetQuery = useQuery({
    ...pictureAssetOptions(profile, tokenProvider),
    enabled: state.open,
  });
  const asset = assetQuery.data ?? null;
  useEffect(
    () =>
      editor.receiveProfile({
        version: profile.version,
        asset,
        limits: profile.pictureUploadLimits,
      }),
    [editor, profile, asset]
  );
  const policy = policyQuery.data;
  const queries = [policyQuery, assetQuery];
  const policyFailed = queries.some((query) => query.isError);
  const policyLoading = queries.some((query) => query.isFetching);
  return {
    editor,
    state,
    policy,
    policyReady: Boolean(policy) && assetQuery.isSuccess && !policyFailed && !policyLoading,
    policyFailed,
    policyLoading,
    reloadPolicy: () => {
      // The Asset is gone, so only the current Profile knows which picture a save replaces.
      if (assetQuery.error && changedElsewhere(assetQuery.error))
        void refresh().catch(() => undefined);
      for (const query of queries) if (query.isError) void query.refetch();
    },
    refreshing,
    writing,
    saving: mutation.isPending,
  };
}
