import { Deferred, Effect } from 'effect';

/** Holds Effect work, which stays interruptible, until a test opens it. */
export class Gate {
  private readonly opened = Deferred.makeUnsafe<void>();
  readonly passed = Deferred.await(this.opened);

  /** Lets held and later work through. Calls after the first do nothing. */
  readonly open = (): void => {
    Effect.runSync(Deferred.succeed(this.opened, undefined));
  };
}
