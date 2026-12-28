import { expect } from 'vitest';

export interface MatchOptions {
  readonly exact?: boolean;
}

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
  const message = `Expected ${description} to be visible`;
  expect(found, message).not.toBeNull();
  if (found === null) throw new Error(message);
  if (expected !== undefined) expectMatch(found, expected, options);
  return found;
}
