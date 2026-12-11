function positive(number: number, subject: string): number {
  if (Number.isSafeInteger(number) && number > 0) return number;
  throw new RangeError(`${subject} number is a positive integer, not ${number}.`);
}

export const issueNumber = (number: number) => positive(number, 'An issue');
export const pullRequestNumber = (number: number) => positive(number, 'A pull request');
