// S1: static mutant (module-level constant) asserted by capability tests.
export const MAX_TAGS = 2 + 1;

// R1: runtime mutants, asserted only by tests nested two describes deep.
export function canAddTag(count: number): boolean {
  return count < MAX_TAGS;
}

// R2: runtime mutants, asserted by a test in a single describe.
export function remaining(count: number): number {
  return MAX_TAGS - count;
}

// R3: runtime mutants, asserted by a top-level test (no describe).
export function isFull(count: number): boolean {
  return count >= MAX_TAGS;
}
