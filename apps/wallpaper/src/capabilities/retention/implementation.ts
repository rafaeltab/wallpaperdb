import { Clock, Effect, Layer } from 'effect';
import { PublishedOutbox, Retention } from './contract.js';

const publishedRetentionMs = 7 * 86_400_000;

export const retentionLayer = Layer.effect(
  Retention,
  Effect.gen(function* () {
    const outbox = yield* PublishedOutbox;
    return {
      prune: Effect.fn('wallpaper.retention.prune')(function* () {
        const cutoff = new Date((yield* Clock.currentTimeMillis) - publishedRetentionMs);
        let deleted = 0;
        for (;;) {
          const batch = yield* outbox.prune(cutoff);
          if (batch === 0) return deleted;
          deleted += batch;
        }
      }),
    };
  })
);
