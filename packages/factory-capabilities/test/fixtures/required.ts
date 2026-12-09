export function requireFixture<T>(value: T, description: string): NonNullable<T> {
  if (value == null) throw new Error(`Expected test fixture value for ${description}`);
  return value;
}
