function positive(number: number, subject: string): number {
  if (Number.isSafeInteger(number) && number > 0) return number;
  throw new RangeError(`${subject} is a positive integer, not ${number}.`);
}

export const issueNumber = (number: number) => positive(number, 'An issue number');
export const pullRequestNumber = (number: number) => positive(number, 'A pull request number');
export const workflowRunId = (id: number) => positive(id, 'A workflow run id');
