import { type Effect, Layer, ManagedRuntime } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'vitest';
import { Creation, creationLayer } from '../src/capabilities/creation/index.js';
import { controlledStore } from './helpers/controlled-store.js';
import { capabilityTests } from './helpers/tags.js';

const owner = { namespace: 'authors', subject: 'creator-1' };
function setup() {
  const store = controlledStore();
  const publications = () =>
    store.messages().flatMap((message) => {
      if (message.kind !== 'publication') return [];
      const { kind: _kind, ...publication } = message;
      return [publication];
    });
  const runtime = ManagedRuntime.make(
    creationLayer('authors').pipe(Layer.provide(store.layer), Layer.provideMerge(TestClock.layer()))
  );
  const run = <A, E>(f: (service: Creation['Service']) => Effect.Effect<A, E>) =>
    runtime.runPromise(Creation.use(f));
  const setTime = (time: string) => runtime.runPromise(TestClock.setTime(Date.parse(time)));
  return { run, setTime, publications, close: () => runtime.dispose() };
}

it(
  'keeps Wallpaper identity separate from its confirmed Asset and publishes its first Source once',
  capabilityTests,
  async () => {
    const s = setup();
    try {
      const started = await s.run((c) => c.begin(owner, 'request-1'));
      expect(started.kind).toBe('wallpaper');
      if (started.kind !== 'wallpaper') throw new Error('Expected Wallpaper');
      const w = started.wallpaper;
      expect(w.state).toBe('creating-asset');
      expect(await s.run((c) => c.begin(owner, 'request-1'))).toEqual(started);
      expect(
        await s.run((c) =>
          c.assetResult({
            wallpaperId: w.id,
            commandId: w.commandId,
            creationEventId: w.creationEventId,
            outcome: 'created',
            assetId: 'asset-1',
          })
        )
      ).toBe('applied');
      expect(
        await s.run((c) =>
          c.expectSource(owner, w.id, { candidateId: 'candidate-1', intentId: 'intent-1' })
        )
      ).toMatchObject({
        kind: 'wallpaper',
        wallpaper: { state: 'accepting-source', assetId: 'asset-1' },
      });
      const confirmation = {
        assetId: 'asset-1',
        candidateId: 'candidate-1',
        sourceId: 'source-1',
        defaultSourceId: 'source-1',
        initialAnalysisSourceId: 'source-1',
        intentId: 'intent-1',
        occurrenceId: 'acceptance-1',
      };
      await s.setTime('2040-01-20T00:00:00.000Z');
      expect(await s.run((c) => c.sourceAccepted(confirmation))).toBe('applied');
      await s.setTime('2040-01-21T00:00:00.000Z');
      expect(await s.run((c) => c.sourceAccepted(confirmation))).toBe('ignored');
      expect(s.publications()).toEqual([
        {
          id: `published:${w.id}`,
          wallpaperId: w.id,
          assetId: 'asset-1',
          firstSourceId: 'source-1',
          initialAnalysisSourceId: 'source-1',
          contributorId: 'creator-1',
          version: 1,
          publishedAt: '2040-01-20T00:00:00.000Z',
          causationId: 'acceptance-1',
        },
      ]);
      expect(await s.run((c) => c.get({ ...owner, subject: 'other' }, w.id))).toEqual({
        kind: 'unavailable',
      });
    } finally {
      await s.close();
    }
  }
);

it(
  'publishes the first Source when confirmations of later Sources arrive before its own',
  capabilityTests,
  async () => {
    const s = setup();
    try {
      const begun = await s.run((c) => c.begin(owner, 'overtaken'));
      if (begun.kind !== 'wallpaper') throw new Error('Expected Wallpaper');
      const w = begun.wallpaper;
      await s.run((c) =>
        c.assetResult({
          wallpaperId: w.id,
          commandId: w.commandId,
          creationEventId: w.creationEventId,
          outcome: 'created',
          assetId: 'asset-1',
        })
      );
      const confirmation = (n: number, defaultSourceId: string) => ({
        assetId: 'asset-1',
        candidateId: `candidate-${n}`,
        intentId: `intent-${n}`,
        sourceId: `source-${n}`,
        defaultSourceId,
        initialAnalysisSourceId: 'source-1',
        occurrenceId: `acceptance-${n}`,
      });
      for (const n of [1, 2, 3])
        await s.run((c) =>
          c.expectSource(owner, w.id, { candidateId: `candidate-${n}`, intentId: `intent-${n}` })
        );
      // The third Source replaced the Default; the second did not.
      expect(await s.run((c) => c.sourceAccepted(confirmation(3, 'source-3')))).toBe('ignored');
      expect(await s.run((c) => c.sourceAccepted(confirmation(2, 'source-1')))).toBe('ignored');
      expect(await s.run((c) => c.sourceAccepted(confirmation(1, 'source-1')))).toBe('applied');
      expect(s.publications()).toMatchObject([
        { firstSourceId: 'source-1', causationId: 'acceptance-1' },
      ]);
    } finally {
      await s.close();
    }
  }
);

it(
  'retains competing registered first-Source intents while fencing unregistered and unrelated confirmations',
  capabilityTests,
  async () => {
    const s = setup();
    try {
      const result = await s.run((c) => c.begin(owner, 'intent-fences'));
      if (result.kind !== 'wallpaper') throw new Error('Expected Wallpaper');
      const w = result.wallpaper;
      const created = {
        wallpaperId: w.id,
        commandId: w.commandId,
        creationEventId: w.creationEventId,
        outcome: 'created' as const,
        assetId: 'asset-1',
      };
      expect(await s.run((c) => c.assetResult({ ...created, creationEventId: 'stale' }))).toBe(
        'ignored'
      );
      expect(await s.run((c) => c.assetResult(created))).toBe('applied');
      expect(await s.run((c) => c.assetResult({ ...created, assetId: 'unrelated' }))).toBe(
        'ignored'
      );
      expect(
        await s.run((c) =>
          c.expectSource({ ...owner, subject: 'attacker' }, w.id, {
            candidateId: 'candidate-1',
            intentId: 'intent-1',
          })
        )
      ).toEqual({ kind: 'unavailable' });
      await s.run((c) =>
        c.expectSource(owner, w.id, { candidateId: 'candidate-1', intentId: 'intent-1' })
      );
      await s.run((c) =>
        c.expectSource(owner, w.id, { candidateId: 'candidate-2', intentId: 'intent-2' })
      );
      const accepted = {
        assetId: 'asset-1',
        candidateId: 'candidate-1',
        intentId: 'intent-1',
        sourceId: 'source-1',
        defaultSourceId: 'source-1',
        initialAnalysisSourceId: 'source-1',
        occurrenceId: 'event-1',
      };
      expect(
        await s.run((c) =>
          c.sourceAccepted({ ...accepted, candidateId: 'unregistered', intentId: 'unregistered' })
        )
      ).toBe('ignored');
      expect(
        await s.run((c) =>
          c.sourceAccepted({
            ...accepted,
            assetId: 'unrelated',
            candidateId: 'candidate-2',
            intentId: 'intent-2',
          })
        )
      ).toBe('ignored');
      expect(s.publications()).toEqual([]);
      expect(await s.run((c) => c.sourceAccepted(accepted))).toBe('applied');
      expect(await s.run((c) => c.sourceAccepted(accepted))).toBe('ignored');
      expect(
        await s.run((c) =>
          c.sourceAccepted({ ...accepted, candidateId: 'candidate-2', intentId: 'intent-2' })
        )
      ).toBe('ignored');
      expect(s.publications()).toHaveLength(1);
      expect(await s.run((c) => c.get(owner, w.id))).toMatchObject({
        wallpaper: {
          state: 'published',
          sourceId: 'source-1',
          intent: { candidateId: 'candidate-1', intentId: 'intent-1' },
        },
      });
    } finally {
      await s.close();
    }
  }
);

it(
  'rejects a non-printable or unbounded creation key at the capability boundary',
  capabilityTests,
  async () => {
    const s = setup();
    try {
      expect(await s.run((c) => c.begin(owner, 'bad\nkey'))).toEqual({ kind: 'conflict' });
      expect(await s.run((c) => c.begin(owner, 'x'.repeat(129)))).toEqual({ kind: 'conflict' });
      expect(await s.run((c) => c.begin({ ...owner, namespace: 'other' }, 'valid'))).toEqual({
        kind: 'forbidden',
      });
    } finally {
      await s.close();
    }
  }
);
it(
  'keeps each Wallpaper read bounded while retaining exact registered winners across many initial retries',
  capabilityTests,
  async () => {
    const s = setup();
    try {
      const result = await s.run((c) => c.begin(owner, 'bounded-registration-work'));
      if (result.kind !== 'wallpaper') throw new Error('Expected Wallpaper');
      const w = result.wallpaper;
      await s.run((c) =>
        c.assetResult({
          wallpaperId: w.id,
          commandId: w.commandId,
          creationEventId: w.creationEventId,
          outcome: 'created',
          assetId: 'bounded-work-asset',
        })
      );
      for (let n = 0; n < 256; n++)
        expect(
          await s.run((c) =>
            c.expectSource(owner, w.id, { candidateId: `candidate-${n}`, intentId: `intent-${n}` })
          )
        ).toMatchObject({ kind: 'wallpaper' });
      const before = await s.run((c) => c.get(owner, w.id));
      expect(JSON.stringify(before).length).toBeLessThan(2048);
      expect(
        await s.run((c) =>
          c.expectSource(owner, w.id, { candidateId: 'candidate-255', intentId: 'intent-255' })
        )
      ).toEqual(before);
      const confirmation = {
        assetId: 'bounded-work-asset',
        candidateId: 'candidate-0',
        intentId: 'intent-0',
        sourceId: 'first',
        defaultSourceId: 'first',
        initialAnalysisSourceId: 'first',
        occurrenceId: 'accepted',
      };
      expect(
        await s.run((c) => c.sourceAccepted({ ...confirmation, intentId: 'unregistered-intent' }))
      ).toBe('ignored');
      expect(await s.run((c) => c.sourceAccepted(confirmation))).toBe('applied');
      expect(s.publications()).toHaveLength(1);
    } finally {
      await s.close();
    }
  }
);
