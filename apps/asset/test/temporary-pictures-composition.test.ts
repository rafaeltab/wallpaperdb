import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Sources } from '../src/capabilities/sources/index.js';
import { splitJpegs } from './fixtures/gain-map.js';
import {
  comparePicture,
  displayedPicture,
  gainMapPictures,
  privateData,
  withOrientation,
} from './fixtures/gain-map-picture.js';
import { compareAppearance, cropSquare, resample, turnAndMirror } from './fixtures/hdr-color.js';
import { type Chart, chartSource, pq10 } from './fixtures/hdr-processing.js';
import { decodeAvif } from './fixtures/hdr-tools.js';
import { serviceCompositionTests } from './helpers/tags.js';
import {
  accept,
  acceptedBytes,
  attemptOriginal,
  createPicture,
  crop,
  expectReclaimed,
  leftSquare,
  owner,
  picture,
  pool,
  sendOriginal,
  service,
  storedInput,
  thresholds,
  toLight,
  useTemporaryPictureServices,
} from './helpers/temporary-picture-service.js';

useTemporaryPictureServices();

describe('temporary pictures in the composed service', serviceCompositionTests, () => {
  it.each([
    { chart: pq10, irot: 0, mirror: 'none' },
    { chart: { ...pq10, transfer: 'hlg', alpha: true }, irot: 1, mirror: 'left-right' },
  ] satisfies { chart: Chart; irot: 0 | 1; mirror: 'none' | 'left-right' }[])(
    'accepts the crop of a $chart.transfer picture where it is displayed, still HDR and without private metadata',
    async ({ chart, irot, mirror }) => {
      const asset = service();
      try {
        const upright = toLight((await decodeAvif(await chartSource(chart))).signal, chart);
        const displayed = turnAndMirror(upright, irot, mirror);
        const body = await chartSource(chart, 0, true, {
          irot,
          ...(mirror === 'none' ? {} : { imir: 1 }),
        });
        expect(body.includes('HDR-FIXTURE-PRIVATE')).toBe(true);
        const assetId = await createPicture(asset);
        const candidateId = await sendOriginal(asset, assetId, body);
        const region = {
          x: 8 / displayed.width,
          y: 16 / displayed.height,
          width: 48 / displayed.width,
          height: 48 / displayed.height,
        };
        expect(await crop(asset, assetId, candidateId, region)).toMatchObject({
          candidate: { status: 'ready' },
        });
        expect(await accept(asset, assetId, candidateId)).toMatchObject({
          candidate: { status: 'accepted' },
        });
        const { facts, bytes } = await acceptedBytes(asset, assetId);
        expect(facts).toMatchObject({
          model: `hdr-${chart.transfer}-avif`,
          width: 512,
          height: 512,
          orientation: 1,
          hasAlpha: chart.alpha,
        });
        expect(bytes.length).toBeLessThanOrEqual(5242880);
        for (const secret of ['HDR-FIXTURE-PRIVATE', 'GPSLatitude'])
          expect(bytes.includes(secret)).toBe(false);
        const decoded = await decodeAvif(bytes);
        const appearance = compareAppearance(
          resample(cropSquare(displayed, 8, 16, 48), 512, 512),
          toLight(decoded.signal, chart),
          chart.gamut,
          thresholds
        );
        expect(appearance.failures).toEqual([]);
        await asset.reclaim();
        await expectReclaimed(candidateId);
        expect((await acceptedBytes(asset, assetId)).bytes).toEqual(bytes);
      } finally {
        await asset.dispose();
      }
    }
  );

  it.each(gainMapPictures)(
    'accepts the crop of an $name photo, still HDR and without private metadata',
    async ({ path, gamut }) => {
      const asset = service();
      try {
        // The older Apple photo is stored turned, as a phone held upright does.
        const orientation = path.includes('apple-old') ? 6 : 1;
        const stored = readFileSync(path);
        const photo = privateData(orientation === 1 ? stored : withOrientation(stored, 6));
        const displayed = await displayedPicture(photo.bytes, orientation);
        const { width, height } = displayed.sdr;
        const assetId = await createPicture(asset);
        const candidateId = await sendOriginal(asset, assetId, photo.bytes);
        const square = [21, 9, 230] as const;
        expect(
          await crop(asset, assetId, candidateId, {
            x: 21 / width,
            y: 9 / height,
            width: 230 / width,
            height: 230 / height,
          })
        ).toMatchObject({ candidate: { status: 'ready' } });
        expect(await accept(asset, assetId, candidateId)).toMatchObject({
          candidate: { status: 'accepted' },
        });
        const { facts, bytes } = await acceptedBytes(asset, assetId);
        expect(facts).toMatchObject({
          model: 'gain-map-iso-jpeg',
          mimeType: 'image/jpeg',
          width: 512,
          height: 512,
          orientation: 1,
        });
        for (const secret of [...photo.markers, 'Exif', 'GPS', 'Apple'])
          expect([secret, bytes.includes(secret)]).toEqual([secret, false]);
        expect(await comparePicture(displayed, square, bytes, gamut)).toEqual({ sdr: [], hdr: [] });
        await asset.reclaim();
        await expectReclaimed(candidateId);
      } finally {
        await asset.dispose();
      }
    }
  );

  it.each([
    [
      'damaged',
      'invalid-image',
      (photo: Buffer) => photo.fill(0, photo.length - 4000, photo.length - 2),
    ],
    ['missing', 'unsupported-source-model', (photo: Buffer) => splitJpegs(photo)[0] ?? photo],
    [
      'contradictory',
      'unsupported-source-model',
      (photo: Buffer) =>
        Buffer.from(
          photo.toString('latin1').replace('>131072<', '>999999<').replace('4.532783', '0.000000'),
          'latin1'
        ),
    ],
  ] as const)('refuses a photo whose gain map is %s', async (_fault, reason, damage) => {
    const asset = service();
    try {
      const assetId = await createPicture(asset);
      const photo = damage(readFileSync(gainMapPictures[2].path));
      expect(await attemptOriginal(asset, assetId, photo)).toMatchObject({
        candidate: { status: 'rejected', reason },
      });
    } finally {
      await asset.dispose();
    }
  });

  it('keeps the winning picture when two crops replace the same one', async () => {
    const asset = service();
    try {
      const assetId = await createPicture(asset);
      const [pq, hlg] = await Promise.all([
        chartSource(pq10),
        chartSource({ ...pq10, transfer: 'hlg' }),
      ]);
      const initial = await sendOriginal(asset, assetId, pq);
      await crop(asset, assetId, initial, leftSquare);
      await accept(asset, assetId, initial);
      const intent = { operation: 'replace-set', expectedSourceSetRevision: '1' } as const;
      const winner = await sendOriginal(asset, assetId, hlg, intent);
      const loser = await sendOriginal(asset, assetId, pq, intent);
      await crop(asset, assetId, winner, leftSquare);
      await crop(asset, assetId, loser, leftSquare);
      expect(await accept(asset, assetId, winner, intent)).toMatchObject({
        candidate: { status: 'accepted' },
      });
      expect(await accept(asset, assetId, loser, intent)).toEqual({
        kind: 'rejected',
        reason: 'source-set-conflict',
      });
      expect((await acceptedBytes(asset, assetId)).facts.model).toBe('hdr-hlg-avif');
    } finally {
      await asset.dispose();
    }
  });

  it('reclaims a cancelled picture after a restart and keeps an unfinished one', async () => {
    const before = service();
    const body = await chartSource(pq10);
    const assetId = await createPicture(before);
    const cancelled = await sendOriginal(before, assetId, body);
    const unfinished = await sendOriginal(before, assetId, body);
    await crop(before, assetId, cancelled, leftSquare);
    await before.runtime.runPromise(Sources.use((s) => s.cancel(owner, assetId, cancelled)));
    await before.dispose();
    const after = service();
    try {
      await after.reclaim();
      await expectReclaimed(cancelled);
      expect(await storedInput(unfinished)).toEqual(body);
      expect(await crop(after, assetId, unfinished, leftSquare)).toMatchObject({
        candidate: { status: 'ready' },
      });
    } finally {
      await after.dispose();
    }
  });

  it('reclaims a picture whose crop failed and one that was abandoned', async () => {
    const tight = service({
      ...picture,
      admission: { ...picture.admission, maxBytes: 64 },
    });
    const impatient = service({
      ...picture,
      temporaryInput: { ...picture.temporaryInput, abandonedMs: 3600000 },
    });
    try {
      const body = await chartSource(pq10);
      const failed = await createPicture(tight);
      const failedId = await sendOriginal(tight, failed, body);
      expect(await crop(tight, failed, failedId, leftSquare)).toMatchObject({
        candidate: { status: 'rejected', reason: 'encoded-size-limit' },
      });
      const abandoned = await createPicture(impatient);
      const abandonedId = await sendOriginal(impatient, abandoned, body);
      await pool.query(
        "UPDATE source_cleanup SET due_at = due_at - interval '1 hour' WHERE id = $1",
        [`candidate:${abandonedId}`]
      );
      await impatient.dispose();
      const restarted = service();
      try {
        await restarted.reclaim();
        await expectReclaimed(failedId);
        await expectReclaimed(abandonedId);
        expect(
          await restarted.runtime.runPromise(
            Sources.use((s) => s.status(owner, abandoned, abandonedId))
          )
        ).toMatchObject({ candidate: { status: 'rejected', reason: 'temporary-input-expired' } });
      } finally {
        await restarted.dispose();
      }
    } finally {
      await tight.dispose();
      await impatient.dispose();
    }
  });

  it('delivers nothing of a picture that is not accepted yet', async () => {
    const asset = service();
    try {
      const assetId = await createPicture(asset);
      const candidateId = await sendOriginal(asset, assetId, await chartSource(pq10));
      await crop(asset, assetId, candidateId, leftSquare);
      const request = {
        width: 'inherit',
        height: 'inherit',
        format: 'preserve',
        motion: 'preserve',
        range: 'preserve',
        gamut: 'preserve',
        depth: 'auto',
        transparency: 'preserve',
      } as const;
      expect(
        await asset.runtime.runPromise(
          Sources.use((s) => s.deliver(assetId, request, { bytes: true }))
        )
      ).toEqual({ kind: 'unavailable' });
    } finally {
      await asset.dispose();
    }
  });
});
