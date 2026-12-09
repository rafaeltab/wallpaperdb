// User-facing text of the Profile capability. Mutation testing does not mutate this file.
export const authenticationRequired = 'Authentication is required';
export const profileChanged = 'Profile has changed since it was last loaded';
export const expectedVersionNotPositiveInteger =
  'Expected Profile version must be a positive integer';
export const displayNameBlank = 'Display name must not be blank';
export const displayNameTooLong = (limit: number) =>
  `Display name must be at most ${limit} characters`;
// A Profile without a display name gets one word from each list. The capability picks among four.
export const displayNameAdjectives = ['quiet', 'bright', 'silver', 'wild'] as const;
export const displayNameNouns = ['aurora', 'canvas', 'horizon', 'pixel'] as const;
export const fallbackDisplayName = (adjective: string, noun: string) => `${adjective} ${noun}`;
export const biographyInvalid = 'Biography Markdown is invalid';
export const biographyWallpaperNotOwned =
  'Biography images must be published wallpapers owned by this Profile.';
export const biographyWallpaperNotAvailable =
  'A referenced wallpaper is not available yet. Check the ID or wait for publication and try again.';
export const stagedPictureUnavailable = 'The staged Profile picture is unavailable';
export const handleLengthOutOfRange = (minimum: number, maximum: number) =>
  `Handle must contain ${minimum}–${maximum} letters, numbers, or single hyphens after normalization`;
export const handleReserved = 'This Handle is reserved; choose another name';
export const handleCooldown = 'You can change your Handle once every seven days';
export const handleInUse = 'This Handle is already in use; choose another name';
export const handleIsCurrent = 'Your current Handle cannot also be an alias';
export const handleOutsideHistory = 'This Handle is outside your retained Profile history';
export const handleClaimed = 'This Handle is already claimed';
export const noAliasSlot = 'No retained alias slot is available';
export const aliasNotFound = 'This Handle is not one of your aliases';
export const aliasNotScheduled = 'Schedule this alias for removal before expiring it immediately';
