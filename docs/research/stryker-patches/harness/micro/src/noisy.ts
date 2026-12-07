// The `true` replacement of the condition leaves an unhandled error behind without failing a test.
export function schedule(fail: boolean): number {
  if (fail) {
    setTimeout(() => {
      throw new Error('boom from a timer');
    }, 0);
  }
  return 1;
}
