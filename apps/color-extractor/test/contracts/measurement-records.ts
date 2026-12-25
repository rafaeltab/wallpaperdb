import type { Effect } from 'effect';
import { describe, expect, it, type TestOptions } from 'vitest';
import type { MeasuredSource, MeasurementRecords } from '../../src/capabilities/analysis/index.js';
import { colorAlgorithmRevision } from '../../src/capabilities/extraction/index.js';
import { measuredImage } from '../fixtures/measurements.js';

export type UseRecords = <A, E>(
  use: (records: MeasurementRecords) => Effect.Effect<A, E>
) => Promise<A>;

export const measuredSource = (assetId: string, sourceId = 'first'): MeasuredSource => ({
  assetId,
  sourceId,
  algorithmRevision: colorAlgorithmRevision,
});

/** Behavior that every measurement store shares. */
export function measurementRecordsContract(classification: TestOptions, records: UseRecords) {
  const red = measuredImage('red');
  const deletedAt = new Date('2026-12-24T10:00:00.000Z');
  const other = { ...red, originalSha256: 'b'.repeat(64) };

  describe('Measurement records contract', classification, () => {
    it('returns the exact measurements once recorded', async () => {
      const source = measuredSource('kept');
      expect(await records((store) => store.find(source))).toBeUndefined();
      expect(await records((store) => store.record(source, red))).toEqual({
        ...red,
        revision: 1,
      });
      expect(await records((store) => store.find(source))).toEqual({ ...red, revision: 1 });
    });

    it('keeps the first record of a Source through concurrent and later analyses', async () => {
      const source = measuredSource('raced');
      const results = await Promise.all(
        [red, other, red, other].map((measured) =>
          records((store) => store.record(source, measured))
        )
      );
      const [first] = results;
      expect(results).toEqual(results.map(() => first));
      expect(await records((store) => store.record(source, other))).toEqual(first);
      expect(await records((store) => store.find(source))).toEqual(first);
    });

    it('numbers the measurements of each Asset from 1, also when they race', async () => {
      const sources = ['one', 'two', 'three', 'four'].map((id) => measuredSource('numbered', id));
      const raced = await Promise.all(
        sources.map((source) => records((store) => store.record(source, red)))
      );
      expect(raced.map((kept) => kept !== 'deleted' && kept.revision).sort()).toEqual([1, 2, 3, 4]);
      const repeated = await Promise.all(
        sources.map((source) => records((store) => store.record(source, other)))
      );
      expect(repeated).toEqual(raced);
      expect(
        await records((store) => store.record(measuredSource('numbered-apart'), red))
      ).toMatchObject({ revision: 1 });
    });

    it('never answers for another Source or another Asset', async () => {
      await records((store) => store.record(measuredSource('scoped'), red));
      expect(
        await records((store) => store.find(measuredSource('scoped', 'second')))
      ).toBeUndefined();
      expect(await records((store) => store.find(measuredSource('neighbor')))).toBeUndefined();
    });

    it('removes every measurement of a deleted Asset and only those, and keeps new ones out', async () => {
      const [first, second] = [measuredSource('ended', 'one'), measuredSource('ended', 'two')];
      const neighbor = measuredSource('not-ended');
      for (const source of [first, second, neighbor])
        await records((store) => store.record(source, red));
      const ending = ['ended', 'never-measured'];
      expect(await records((store) => store.forget(ending, deletedAt))).toBe(1);
      for (const source of [first, second, measuredSource('never-measured')]) {
        expect(await records((store) => store.find(source))).toBe('deleted');
        expect(await records((store) => store.record(source, other))).toBe('deleted');
      }
      expect(await records((store) => store.forget(ending, deletedAt))).toBe(0);
      const measured = await records((store) => store.assets());
      expect(measured).toContain('not-ended');
      expect(measured).not.toContain('ended');
      expect(await records((store) => store.find(neighbor))).toEqual({ ...red, revision: 1 });
    });

    it('keeps no measurement that races with the deletion of its Asset', async () => {
      const ids = Array.from({ length: 20 }, (_, index) => `ending-${index}`);
      await Promise.all(
        ids.flatMap((id) => [
          records((store) => store.record(measuredSource(id), red)),
          records((store) => store.forget([id], deletedAt)),
          records((store) => store.record(measuredSource(id, 'second'), red)),
        ])
      );
      const measured = await records((store) => store.assets());
      expect(measured.filter((id) => id.startsWith('ending-'))).toEqual([]);
    });
  });
}
