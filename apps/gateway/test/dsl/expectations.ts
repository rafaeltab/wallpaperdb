import { expect } from 'vitest';

export interface MatchOptions {
  readonly exact?: boolean;
}

/** Matches the listed fields, or the whole value when `exact`. */
export function expectMatch(actual: unknown, expected: object, options?: MatchOptions): void {
  if (options?.exact) {
    expect(actual).toEqual(expected);
  } else {
    expect(actual).toMatchObject(expected);
  }
}
