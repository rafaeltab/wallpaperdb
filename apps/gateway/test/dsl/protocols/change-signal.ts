import { Effect } from 'effect';

const defaultTimeoutMs = 10_000;

/** Settles like the work, or rejects if that takes too long. */
export function within<T>(timeoutMs: number, work: Promise<T>): Promise<T> {
  return Effect.runPromise(
    Effect.tryPromise({ try: () => work, catch: (error) => error }).pipe(Effect.timeout(timeoutMs))
  );
}

export class ChangeSignal {
  private readonly checks = new Set<() => void>();

  notify(): void {
    for (const check of [...this.checks]) check();
  }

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
          timedOut.message = `Timed out waiting for ${describe()}`;
          reject(timedOut);
        });
      deadline.addEventListener('abort', expire);
      this.checks.add(check);
      check();
    });
  }
}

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
