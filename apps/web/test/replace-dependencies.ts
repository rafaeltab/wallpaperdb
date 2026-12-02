import { afterAll } from 'vitest';

export function replaceDependencies<T extends object>(
  dependencies: T,
  replacements: Partial<Record<keyof T, unknown>>
) {
  const original = { ...dependencies };
  Object.assign(dependencies, replacements);
  afterAll(() => {
    Object.assign(dependencies, original);
  });
}
