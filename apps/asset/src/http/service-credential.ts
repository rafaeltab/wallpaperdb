import { timingSafeEqual } from 'node:crypto';

/** Checks one service's bearer token. Without a configured token it refuses every caller. */
export function serviceCredential(token: string | undefined) {
  const expected = token ? Buffer.from(`Bearer ${token}`) : undefined;
  return (authorization: string | undefined): boolean => {
    const supplied = Buffer.from(authorization ?? '');
    return (
      expected !== undefined &&
      supplied.length === expected.length &&
      timingSafeEqual(supplied, expected)
    );
  };
}
