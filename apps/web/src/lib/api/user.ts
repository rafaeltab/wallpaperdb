import { getAuthToken } from '@/lib/auth/token-provider';

export interface PicturePolicy {
  output: { width: number; height: number; mimeType: 'image/webp'; colorSpace: 'srgb' };
  maxOutputBytes: number;
  acceptedSourceFormats: string[];
  animation: { available: boolean };
  encoding: { staticQuality: number; animationQuality: number };
}

export interface ProfileAlias {
  handle: string;
  claimGeneration: number;
  createdAt?: string;
  expiresAt?: string | null;
}

export interface HistoricalHandle {
  handle: string;
  eligibleUntil: string;
  unavailableReason: 'claimed' | 'alias-limit' | null;
}

export interface Profile {
  id: string;
  handle: string;
  displayName: string;
  biographyMarkdown: string;
  biographyMaxLength?: number;
  pictureAssetId: string | null;
  pictureImportStatus?: 'pending' | 'retrying' | 'complete';
  pictureUploadLimits: { maxBytes: number; maxPixels: number; maxDecodedBytes: number };
  version: number;
  createdAt: string;
  updatedAt: string;
  lastHandleChangedAt?: string | null;
  aliases?: ProfileAlias[];
  retainedAliasLimit?: number;
  historicalHandles?: HistoricalHandle[];
}

export class UserApiError extends Error {
  readonly status: number;
  readonly type?: string;
  readonly nextHandleChangeAt?: string;

  constructor(
    message: string,
    status: number,
    details: { type?: string; nextHandleChangeAt?: string } = {}
  ) {
    super(message);
    this.name = 'UserApiError';
    this.status = status;
    this.type = details.type;
    this.nextHandleChangeAt = details.nextHandleChangeAt;
  }
}

interface UserApiClientOptions {
  baseUrl: string;
  tokenProvider: () => Promise<string | null>;
}

interface EnsureProfileOptions {
  signal?: AbortSignal;
  expectedProfileId?: string;
  tokenProvider?: () => Promise<string | null>;
}

interface UpdateProfileOptions {
  displayName?: string;
  biographyMarkdown?: string;
  expectedVersion: number;
  expectedProfileId?: string;
  tokenProvider?: () => Promise<string | null>;
}

interface UpdateHandleOptions {
  handle: string;
  expectedVersion: number;
  expectedProfileId?: string;
  tokenProvider?: () => Promise<string | null>;
}

interface AliasCommandOptions {
  handle: string;
  expectedVersion: number;
  expectedProfileId?: string;
  tokenProvider?: () => Promise<string | null>;
}

interface PictureCommandOptions {
  expectedVersion: number;
  expectedProfileId?: string;
  tokenProvider?: () => Promise<string | null>;
}

interface UploadPictureOptions extends PictureCommandOptions {
  picture: File;
}

export function createUserApiClient({ baseUrl, tokenProvider }: UserApiClientOptions) {
  const normalizedBaseUrl = baseUrl.replace(/\/+$/, '');

  return {
    async picturePolicy(options: EnsureProfileOptions = {}): Promise<PicturePolicy> {
      const token = await (options.tokenProvider ?? tokenProvider)();
      if (!token) throw new UserApiError('Authentication token is not ready', 401);
      const response = await fetch(`${normalizedBaseUrl}/profile/me/picture-policy`, {
        headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
        signal: options.signal,
      });
      if (!response.ok) throw await userApiError(response);
      const policy: unknown = await response.json();
      if (!isPicturePolicy(policy))
        throw new UserApiError('User API returned malformed picture rules', 502);
      return policy;
    },
    async uploadPicture(options: UploadPictureOptions): Promise<Profile> {
      const token = await (options.tokenProvider ?? tokenProvider)();
      if (!token) throw new UserApiError('Authentication token is not ready', 401);
      const form = new FormData();
      form.set('picture', options.picture);
      form.set('expectedVersion', String(options.expectedVersion));

      const response = await fetch(`${normalizedBaseUrl}/profile/me/picture`, {
        method: 'PUT',
        headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
        body: form,
      });
      if (!response.ok) throw await userApiError(response);
      const profile: unknown = await response.json();
      if (!isProfile(profile)) throw new UserApiError('User API returned a malformed Profile', 502);
      if (options.expectedProfileId && profile.id !== options.expectedProfileId) {
        throw new UserApiError('User API returned a Profile for another User', 502);
      }
      return profile;
    },

    async removePicture(options: PictureCommandOptions): Promise<Profile> {
      const token = await (options.tokenProvider ?? tokenProvider)();
      if (!token) throw new UserApiError('Authentication token is not ready', 401);
      const response = await fetch(`${normalizedBaseUrl}/profile/me/picture`, {
        method: 'DELETE',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ expectedVersion: options.expectedVersion }),
      });
      if (!response.ok) throw await userApiError(response);
      const profile: unknown = await response.json();
      if (!isProfile(profile)) throw new UserApiError('User API returned a malformed Profile', 502);
      if (options.expectedProfileId && profile.id !== options.expectedProfileId) {
        throw new UserApiError('User API returned a Profile for another User', 502);
      }
      return profile;
    },

    async reactivateAlias(options: AliasCommandOptions): Promise<Profile> {
      const token = await (options.tokenProvider ?? tokenProvider)();
      if (!token) throw new UserApiError('Authentication token is not ready', 401);

      const response = await fetch(
        `${normalizedBaseUrl}/profile/me/aliases/${encodeURIComponent(options.handle)}`,
        {
          method: 'PUT',
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ expectedVersion: options.expectedVersion }),
        }
      );
      if (!response.ok) throw await userApiError(response);

      const profile: unknown = await response.json();
      if (!isProfile(profile)) {
        throw new UserApiError('User API returned a malformed Profile', 502);
      }
      if (options.expectedProfileId && profile.id !== options.expectedProfileId) {
        throw new UserApiError('User API returned a Profile for another User', 502);
      }
      return profile;
    },

    async expireAlias(options: AliasCommandOptions): Promise<Profile> {
      const token = await (options.tokenProvider ?? tokenProvider)();
      if (!token) throw new UserApiError('Authentication token is not ready', 401);

      const response = await fetch(
        `${normalizedBaseUrl}/profile/me/aliases/${encodeURIComponent(options.handle)}/expire`,
        {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ expectedVersion: options.expectedVersion }),
        }
      );
      if (!response.ok) throw await userApiError(response);

      const profile: unknown = await response.json();
      if (!isProfile(profile)) {
        throw new UserApiError('User API returned a malformed Profile', 502);
      }
      if (options.expectedProfileId && profile.id !== options.expectedProfileId) {
        throw new UserApiError('User API returned a Profile for another User', 502);
      }
      return profile;
    },

    async scheduleAliasRemoval(options: AliasCommandOptions): Promise<Profile> {
      const token = await (options.tokenProvider ?? tokenProvider)();
      if (!token) throw new UserApiError('Authentication token is not ready', 401);

      const response = await fetch(
        `${normalizedBaseUrl}/profile/me/aliases/${encodeURIComponent(options.handle)}`,
        {
          method: 'DELETE',
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ expectedVersion: options.expectedVersion }),
        }
      );
      if (!response.ok) throw await userApiError(response);

      const profile: unknown = await response.json();
      if (!isProfile(profile)) {
        throw new UserApiError('User API returned a malformed Profile', 502);
      }
      if (options.expectedProfileId && profile.id !== options.expectedProfileId) {
        throw new UserApiError('User API returned a Profile for another User', 502);
      }
      return profile;
    },

    async ensureProfile(options: EnsureProfileOptions = {}): Promise<Profile> {
      const token = await (options.tokenProvider ?? tokenProvider)();
      if (!token) throw new UserApiError('Authentication token is not ready', 401);

      const response = await fetch(`${normalizedBaseUrl}/profile/me/ensure`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
        },
        signal: options.signal,
      });

      if (!response.ok) {
        throw await userApiError(response);
      }

      const profile: unknown = await response.json();
      if (!isProfile(profile)) {
        throw new UserApiError('User API returned a malformed Profile', 502);
      }
      if (options.expectedProfileId && profile.id !== options.expectedProfileId) {
        throw new UserApiError('User API returned a Profile for another User', 502);
      }
      return profile;
    },

    async updateHandle(options: UpdateHandleOptions): Promise<Profile> {
      const token = await (options.tokenProvider ?? tokenProvider)();
      if (!token) throw new UserApiError('Authentication token is not ready', 401);

      const response = await fetch(`${normalizedBaseUrl}/profile/me/handle`, {
        method: 'PUT',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ handle: options.handle, expectedVersion: options.expectedVersion }),
      });
      if (!response.ok) throw await userApiError(response);

      const profile: unknown = await response.json();
      if (!isProfile(profile)) {
        throw new UserApiError('User API returned a malformed Profile', 502);
      }
      if (options.expectedProfileId && profile.id !== options.expectedProfileId) {
        throw new UserApiError('User API returned a Profile for another User', 502);
      }
      return profile;
    },

    async updateProfile(options: UpdateProfileOptions): Promise<Profile> {
      const token = await (options.tokenProvider ?? tokenProvider)();
      if (!token) throw new UserApiError('Authentication token is not ready', 401);

      const response = await fetch(`${normalizedBaseUrl}/profile/me`, {
        method: 'PATCH',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          displayName: options.displayName,
          biographyMarkdown: options.biographyMarkdown,
          expectedVersion: options.expectedVersion,
        }),
      });

      if (!response.ok) {
        throw await userApiError(response);
      }

      const profile: unknown = await response.json();
      if (!isProfile(profile)) {
        throw new UserApiError('User API returned a malformed Profile', 502);
      }
      if (options.expectedProfileId && profile.id !== options.expectedProfileId) {
        throw new UserApiError('User API returned a Profile for another User', 502);
      }
      return profile;
    },
  };
}

async function userApiError(response: Response): Promise<UserApiError> {
  let message = `User API request failed with status ${response.status}`;
  const details: { type?: string; nextHandleChangeAt?: string } = {};
  try {
    const body = (await response.json()) as {
      detail?: unknown;
      message?: unknown;
      type?: unknown;
      nextHandleChangeAt?: unknown;
    };
    if (typeof body.detail === 'string') message = body.detail;
    else if (typeof body.message === 'string') message = body.message;
    if (typeof body.type === 'string') details.type = body.type;
    if (typeof body.nextHandleChangeAt === 'string')
      details.nextHandleChangeAt = body.nextHandleChangeAt;
  } catch {
    // Preserve the status-based message for non-JSON responses.
  }
  return new UserApiError(message, response.status, details);
}

function isResponseObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isPictureOutput(output: Record<string, unknown>): boolean {
  return (
    isPositiveSafeInteger(output.width) &&
    isPositiveSafeInteger(output.height) &&
    output.mimeType === 'image/webp' &&
    output.colorSpace === 'srgb'
  );
}

function isAcceptedFormatList(formats: unknown): boolean {
  return (
    Array.isArray(formats) &&
    formats.length > 0 &&
    formats.every((format) => typeof format === 'string')
  );
}

function isPictureQuality(value: unknown): boolean {
  return isPositiveSafeInteger(value) && value <= 100;
}

function isPicturePolicy(value: unknown): value is PicturePolicy {
  if (!isResponseObject(value)) return false;
  const { output, animation, encoding } = value;
  if (!isResponseObject(output) || !isResponseObject(animation) || !isResponseObject(encoding))
    return false;
  return (
    isPictureOutput(output) &&
    isPositiveSafeInteger(value.maxOutputBytes) &&
    isAcceptedFormatList(value.acceptedSourceFormats) &&
    typeof animation.available === 'boolean' &&
    isPictureQuality(encoding.staticQuality) &&
    isPictureQuality(encoding.animationQuality)
  );
}

function hasPictureUploadLimits(value: unknown): boolean {
  return (
    isResponseObject(value) &&
    ['maxBytes', 'maxPixels', 'maxDecodedBytes'].every((key) => isPositiveSafeInteger(value[key]))
  );
}

function isProfile(value: unknown): value is Profile {
  if (!isResponseObject(value) || !hasPictureUploadLimits(value.pictureUploadLimits)) return false;
  return (
    typeof value.id === 'string' &&
    typeof value.handle === 'string' &&
    typeof value.displayName === 'string' &&
    typeof value.biographyMarkdown === 'string' &&
    (value.pictureAssetId === null || typeof value.pictureAssetId === 'string') &&
    Number.isInteger(value.version) &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string'
  );
}

export const userApi = createUserApiClient({
  baseUrl: import.meta.env.VITE_USER_URL || '/user',
  tokenProvider: getAuthToken,
});
