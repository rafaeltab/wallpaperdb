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

export function expectVisible<A>(
  found: A | null,
  description: string,
  expected?: object,
  options?: MatchOptions
): A {
  expect(found).not.toBeNull();
  if (found === null) throw new Error(`Expected ${description} to be visible`);
  if (expected !== undefined) expectMatch(found, expected, options);
  return found;
}
