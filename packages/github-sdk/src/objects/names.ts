export function named(name: string, subject: string): string {
  if (name !== '') return name;
  throw new RangeError(`${subject} is not empty.`);
}
