const defaultTimeoutMs = 10_000;

/**
 * Wakes waiting tests whenever a test double changes, so that they never poll it. The telemetry
 * privacy subprocess loads this module, so it must not import Vitest.
 */
export class ChangeSignal {
  private readonly checks = new Set<() => void>();

  notify(): void {
    for (const check of [...this.checks]) check();
  }

  /** Checks the condition now and at every change. An error that it throws ends the wait. */
  waitUntil(
    holds: () => boolean,
    describe: () => string,
    timeoutMs = defaultTimeoutMs
  ): Promise<void> {
    // Created here because the deadline's own stack does not lead to the waiting test.
    const timedOut = new Error();
    const deadline = AbortSignal.timeout(timeoutMs);
    return new Promise<void>((resolve, reject) => {
      const finish = (settle: () => void) => {
        this.checks.delete(check);
        deadline.removeEventListener('abort', expire);
        settle();
      };
      const check = () => {
        try {
          if (holds()) finish(resolve);
        } catch (error) {
          finish(() => reject(error));
        }
      };
      const expire = () =>
        finish(() => {
          timedOut.message = `Timed out after ${timeoutMs} ms waiting for ${describe()}`;
          reject(timedOut);
        });
      deadline.addEventListener('abort', expire);
      this.checks.add(check);
      check();
    });
  }
}

/** Counts what a test double sees and lets a test wait for an exact count. */
export class Tally {
  private count = 0;
  private readonly changed = new ChangeSignal();

  constructor(private readonly name: string) {}

  get value(): number {
    return this.count;
  }

  add(change = 1): void {
    this.count += change;
    this.changed.notify();
  }

  waitFor(expected: number, timeoutMs?: number): Promise<void> {
    return this.changed.waitUntil(
      () => this.count === expected,
      () => `${expected} ${this.name}, but there were ${this.count}`,
      timeoutMs
    );
  }
}
