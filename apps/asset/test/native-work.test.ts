import { Deferred, Effect, Exit, Fiber, ManagedRuntime } from 'effect';
import { expect, it } from 'vitest';
import {
  NativeWork,
  nativeWorkLayer,
  processNativeWorkLayer,
  type NativeLimits,
} from '../src/adapters/native/index.js';
import { drivenAdapterUnitTests } from './helpers/tags.js';

function harness(limits: NativeLimits = { maxFiles: 2, maxBackgroundFiles: 1 }) {
  const runtime = ManagedRuntime.make(nativeWorkLayer(limits));
  const started: string[] = [];
  const hold = (lane: 'foreground' | 'background', name: string) =>
    Effect.gen(function* () {
      const native = yield* NativeWork;
      const release = yield* Deferred.make<void>();
      const fiber = yield* native
        .run(
          lane,
          Effect.sync(() => started.push(name)).pipe(Effect.andThen(Deferred.await(release)))
        )
        .pipe(Effect.forkDetach);
      return { fiber, release: Deferred.succeed(release, undefined) };
    });
  const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));
  return { runtime, started, hold, settle };
}

it(
  'limits native files to two in total with at most one background file',
  drivenAdapterUnitTests,
  async () => {
    const { runtime, started, hold, settle } = harness();
    try {
      await runtime.runPromise(
        Effect.gen(function* () {
          const background = yield* hold('background', 'background-1');
          const queuedBackground = yield* hold('background', 'background-2');
          yield* settle;
          expect(started).toEqual(['background-1']);
          const foreground = yield* hold('foreground', 'foreground-1');
          yield* settle;
          expect(started).toEqual(['background-1', 'foreground-1']);
          const queuedForeground = yield* hold('foreground', 'foreground-2');
          yield* settle;
          expect(started).toHaveLength(2);
          yield* background.release;
          yield* settle;
          expect(started).toHaveLength(3);
          expect(started.slice(0, 2)).toEqual(['background-1', 'foreground-1']);
          yield* foreground.release;
          yield* settle;
          expect(started).toHaveLength(4);
          yield* queuedBackground.release;
          yield* queuedForeground.release;
          yield* Fiber.join(queuedBackground.fiber);
          yield* Fiber.join(queuedForeground.fiber);
        })
      );
    } finally {
      await runtime.dispose();
    }
  }
);

it(
  'lets foreground intake use every file while background work waits',
  drivenAdapterUnitTests,
  async () => {
    const { runtime, started, hold, settle } = harness();
    try {
      await runtime.runPromise(
        Effect.gen(function* () {
          const first = yield* hold('foreground', 'foreground-1');
          const second = yield* hold('foreground', 'foreground-2');
          const background = yield* hold('background', 'background-1');
          yield* settle;
          expect(started).toEqual(['foreground-1', 'foreground-2']);
          yield* first.release;
          yield* settle;
          expect(started).toEqual(['foreground-1', 'foreground-2', 'background-1']);
          yield* second.release;
          yield* background.release;
          yield* Fiber.join(background.fiber);
        })
      );
    } finally {
      await runtime.dispose();
    }
  }
);

it(
  'releases running and queued slots when native work is interrupted',
  drivenAdapterUnitTests,
  async () => {
    const { runtime, started, hold, settle } = harness();
    try {
      await runtime.runPromise(
        Effect.gen(function* () {
          const running = yield* hold('background', 'running');
          const queued = yield* hold('background', 'queued');
          yield* settle;
          yield* Fiber.interrupt(queued.fiber);
          yield* Fiber.interrupt(running.fiber);
          const replacement = yield* hold('background', 'replacement');
          const foreground = yield* hold('foreground', 'foreground');
          yield* settle;
          expect(started).toEqual(['running', 'replacement', 'foreground']);
          yield* replacement.release;
          yield* foreground.release;
          yield* Fiber.join(replacement.fiber);
        })
      );
    } finally {
      await runtime.dispose();
    }
  }
);

it('rejects background limits above the total native limit', drivenAdapterUnitTests, () => {
  expect(() => nativeWorkLayer({ maxFiles: 1, maxBackgroundFiles: 2 })).toThrow(
    'Background native files cannot exceed the total native file limit'
  );
  expect(() => nativeWorkLayer({ maxFiles: 0, maxBackgroundFiles: 0 })).toThrow();
});

it(
  'bounds pending dispatch without blocking a free foreground slot, and restores queue space',
  drivenAdapterUnitTests,
  async () => {
    const { runtime, started, hold, settle } = harness({
      maxFiles: 2,
      maxBackgroundFiles: 1,
      maxPendingFiles: 1,
    });
    try {
      await runtime.runPromise(
        Effect.gen(function* () {
          const native = yield* NativeWork;
          const bg1 = yield* hold('background', 'bg-1');
          const bg2 = yield* hold('background', 'bg-2');
          yield* settle;
          // One background file is pending, yet foreground still takes its reserved free slot.
          const fg1 = yield* hold('foreground', 'fg-1');
          yield* settle;
          expect(started).toEqual(['bg-1', 'fg-1']);
          // Both slots are busy and one file is already pending, so another caller fails fast.
          const rejected = yield* Effect.exit(native.run('foreground', Effect.succeed('excess')));
          expect(Exit.isFailure(rejected)).toBe(true);
          expect(JSON.stringify(rejected)).toContain('NativeCapacityExceeded');
          // Interrupting the pending file frees queue capacity for a new waiter.
          yield* Fiber.interrupt(bg2.fiber);
          const fg2 = yield* hold('foreground', 'fg-2');
          yield* settle;
          yield* fg1.release;
          yield* settle;
          expect(started).toEqual(['bg-1', 'fg-1', 'fg-2']);
          yield* bg1.release;
          yield* fg2.release;
          yield* Fiber.join(fg2.fiber);
        })
      );
    } finally {
      await runtime.dispose();
    }
  }
);

it(
  'refuses a second process limiter while one is live, so one process never splits its budget',
  drivenAdapterUnitTests,
  async () => {
    const limits = { maxFiles: 1, maxBackgroundFiles: 1 };
    const first = ManagedRuntime.make(processNativeWorkLayer(limits));
    const second = ManagedRuntime.make(processNativeWorkLayer(limits));
    try {
      await first.runPromise(NativeWork.use(() => Effect.void));
      await expect(second.runPromise(NativeWork.use(() => Effect.void))).rejects.toThrow(
        'This process already has a native limiter'
      );
      await first.dispose();
      const replacement = ManagedRuntime.make(processNativeWorkLayer(limits));
      try {
        await replacement.runPromise(NativeWork.use(() => Effect.void));
      } finally {
        await replacement.dispose();
      }
    } finally {
      await first.dispose();
      await second.dispose();
    }
  }
);
