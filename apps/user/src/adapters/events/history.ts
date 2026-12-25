import { Effect, Layer } from 'effect';
import { WallpaperHistory } from '../../capabilities/maintenance/index.js';
import { broker, EventsBroker } from './broker.js';

export const wallpaperHistoryLayer = (options: { readonly stream: string }) =>
  Layer.effect(
    WallpaperHistory,
    Effect.gen(function* () {
      const { manager } = yield* EventsBroker;
      return WallpaperHistory.of({
        oldest: () =>
          broker('inspect-wallpaper-history', () => manager.streams.info(options.stream)).pipe(
            Effect.map(({ state }) => (state.messages === 0 ? null : new Date(state.first_ts)))
          ),
      });
    })
  );
