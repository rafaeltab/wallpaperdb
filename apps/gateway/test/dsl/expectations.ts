import { expect } from 'vitest';
import type { SearchWriteOutcome } from './protocols/search-server.js';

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

const applied = { _tag: 'Success', success: { _tag: 'Completed' } };
const unchanged = { _tag: 'Success', success: { _tag: 'Ignored' } };
const unavailable = { _tag: 'Failure', failure: { _tag: 'ProjectionUnavailable' } };

export function expectWriteApplied(outcome: SearchWriteOutcome) {
  expect(outcome).toMatchObject(applied);
}

export function expectAllWritesApplied(outcomes: readonly SearchWriteOutcome[]) {
  expect(outcomes).toEqual(outcomes.map(() => expect.objectContaining(applied)));
}

export function expectWriteUnchanged(outcome: SearchWriteOutcome) {
  expect(outcome).toMatchObject(unchanged);
}

export function expectWriteUnavailable(outcome: SearchWriteOutcome) {
  expect(outcome).toMatchObject(unavailable);
}

export function expectWriteSucceeded(outcome: SearchWriteOutcome) {
  expect(outcome).toMatchObject({ _tag: 'Success' });
}
