export function pictureImportPollInterval(
  status: string | undefined,
  writing: boolean
): number | false {
  return !writing && (status === 'pending' || status === 'retrying') ? 5000 : false;
}
export function shouldClearOwnerProfile(
  previous: string | null,
  active: string | null,
  loaded: boolean
): boolean {
  return loaded && (!active || Boolean(previous && previous !== active));
}
