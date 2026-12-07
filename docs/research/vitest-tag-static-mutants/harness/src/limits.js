// S1: static mutant (module-level constant), asserted by tagged AND untagged tests.
export const MAX_TAGS = 2 + 1;
// S2: static mutant asserted ONLY by untagged tests.
export const SEPARATOR = 1 + 1;

// R1: runtime mutant asserted by tagged and untagged tests.
export function canAddTag(count) {
  return count < MAX_TAGS;
}
// R2: runtime mutant asserted ONLY by untagged tests.
export function joinWidth(parts) {
  return parts * SEPARATOR;
}
