import { Effect, Layer, ManagedRuntime } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  AttachmentFailure,
  type ImportAttachmentOutcome,
  type PictureAttachment,
  PictureAttachments,
} from '../src/capabilities/picture-attachments/index.js';
import {
  AssetPictures,
  PictureImports,
  PictureImportStore,
  PictureImportUnavailable,
  pictureImportsLayer,
  PictureSource,
} from '../src/capabilities/picture-imports/index.js';
import { Pictures, PictureUnavailable } from '../src/capabilities/pictures/index.js';
import { capabilityTests } from './helpers/tags.js';

const leaseDurationMs = 61_000;
const unused = () => Effect.die('Unexpected picture import operation');
const unavailable = (operation: string) =>
  Effect.fail(new PictureImportUnavailable({ operation, cause: { reason: 'temporary' } }));
const attachment = (changes: Partial<PictureAttachment> = {}): PictureAttachment => ({
  id: 'attachment',
  profileId: 'owner',
  key: 'clerk-import:attachment',
  origin: 'clerk-import',
  expectedVersion: 1,
  commandId: 'create',
  creationEventId: 'created',
  deleteCommandId: 'delete',
  deletionEventId: 'deleted',
  createdAt: '1970-01-01T00:00:00.000Z',
  state: 'creating-asset',
  assetId: null,
  sourceIntent: null,
  sourceId: null,
  deletion: 'none',
  ...changes,
});
const awaitingSource = attachment({ state: 'awaiting-source', assetId: 'asset' });
const acceptingSource = attachment({
  state: 'accepting-source',
  assetId: 'asset',
  sourceIntent: { candidateId: 'candidate', intentId: 'attachment' },
});
const found = (current: PictureAttachment): ImportAttachmentOutcome => ({
  kind: 'attachment',
  attachment: current,
  reserved: false,
});
const target = { assetId: 'asset', profileId: 'owner', intentId: 'attachment' };

/** Every step succeeds unless a test replaces it; `calls` lists the outside effects in order. */
function setup(ids = ['owner']) {
  const calls: unknown[] = [];
  const jobs = new Map(
    ids.map((profileId) => [
      profileId,
      {
        status: 'pending',
        attempts: 0,
        nextAttemptAt: 0,
        leaseUntil: 0,
        lease: 0,
      },
    ])
  );
  const job = (profileId = 'owner') => {
    const current = jobs.get(profileId);
    if (!current) throw new Error(`No import for ${profileId}`);
    return current;
  };
  const respond = {
    claim: (_profileId: string): Effect.Effect<void, PictureImportUnavailable> => Effect.void,
    settle: (_profileId: string): Effect.Effect<void, PictureImportUnavailable> => Effect.void,
    begin: (_profileId: string): Effect.Effect<ImportAttachmentOutcome, AttachmentFailure> =>
      Effect.succeed(found(awaitingSource)),
    download: (_url: string): ReturnType<PictureSource['download']> =>
      Effect.succeed({ _tag: 'Downloaded', bytes: Buffer.from('source') }),
    canonicalize: (): ReturnType<Pictures['canonicalize']> =>
      Effect.succeed({
        _tag: 'Processed',
        picture: {
          bytes: Buffer.from('canonical'),
          mimeType: 'image/webp',
          width: 512,
          height: 512,
        },
      }),
    submit: (): ReturnType<AssetPictures['submit']> =>
      Effect.succeed({ _tag: 'Ready', candidateId: 'candidate' }),
    expect: (): ReturnType<PictureAttachments['expectSource']> =>
      Effect.succeed({ kind: 'attachment', attachment: acceptingSource }),
    accept: (): ReturnType<AssetPictures['accept']> => Effect.succeed('accepted'),
  };
  const held = (claim: { profileId: string; leaseToken: string }) => {
    const current = job(claim.profileId);
    return current.leaseUntil > 0 && String(current.lease) === claim.leaseToken
      ? current
      : undefined;
  };
  const runtime = ManagedRuntime.make(
    pictureImportsLayer({ leaseDurationMs }).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(PictureImportStore, {
            due: (now, cursor) =>
              Effect.sync(() =>
                [...jobs]
                  .map(([profileId, current]) => ({
                    profileId,
                    current,
                    nextAttemptAt: new Date(current.nextAttemptAt),
                  }))
                  .filter(
                    ({ profileId, current, nextAttemptAt }) =>
                      current.status !== 'complete' &&
                      nextAttemptAt <= now &&
                      current.leaseUntil <= now.getTime() &&
                      (!cursor ||
                        nextAttemptAt > cursor.nextAttemptAt ||
                        (nextAttemptAt.getTime() === cursor.nextAttemptAt.getTime() &&
                          profileId > cursor.profileId))
                  )
                  .sort(
                    (a, b) =>
                      a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime() ||
                      a.profileId.localeCompare(b.profileId)
                  )
                  .slice(0, 100)
                  .map(({ profileId, nextAttemptAt }) => ({ profileId, nextAttemptAt }))
              ),
            claim: (profileId, now, duration) =>
              Effect.gen(function* () {
                yield* respond.claim(profileId);
                const current = job(profileId);
                if (current.status === 'complete' || current.leaseUntil > now.getTime())
                  return null;
                current.lease++;
                current.leaseUntil = now.getTime() + duration;
                return {
                  profileId,
                  sourceUrl: `https://img.clerk.com/${profileId}`,
                  leaseToken: String(current.lease),
                  attempts: current.attempts++,
                };
              }),
            reschedule: (claim, { at, attempts, retrying }) =>
              Effect.gen(function* () {
                yield* respond.settle(claim.profileId);
                const current = held(claim);
                if (!current) return;
                current.attempts = attempts;
                current.nextAttemptAt = at.getTime();
                current.leaseUntil = 0;
                if (retrying) current.status = 'retrying';
              }),
            end: (claim) =>
              Effect.gen(function* () {
                yield* respond.settle(claim.profileId);
                const current = held(claim);
                if (!current) return;
                calls.push(['end', claim.profileId]);
                current.status = 'complete';
                current.leaseUntil = 0;
              }),
          }),
          Layer.succeed(PictureAttachments, {
            begin: unused,
            get: unused,
            assetResult: unused,
            sourceAccepted: unused,
            beginImport: ({ profileId }) => Effect.suspend(() => respond.begin(profileId)),
            expectSource: (principal, id, source) =>
              Effect.suspend(() => {
                calls.push(['expect', principal, id, source]);
                return respond.expect();
              }),
            cancel: (principal, id) =>
              Effect.sync(() => {
                calls.push(['cancel', principal, id]);
                return { kind: 'attachment', attachment: attachment({ state: 'cancelled' }) };
              }),
          }),
          Layer.succeed(PictureSource, {
            download: (url) =>
              Effect.suspend(() => {
                calls.push(['download', url]);
                return respond.download(url);
              }),
          }),
          Layer.succeed(Pictures, {
            policy: unused,
            stage: unused,
            upload: unused,
            pictureAvailable: unused,
            cleanupExpired: unused,
            canonicalize: (principal, bytes) =>
              Effect.suspend(() => {
                calls.push(['canonicalize', principal, bytes.toString()]);
                return respond.canonicalize();
              }),
          }),
          Layer.succeed(AssetPictures, {
            submit: (to, bytes) =>
              Effect.suspend(() => {
                calls.push(['submit', to, bytes.toString()]);
                return respond.submit();
              }),
            accept: (to, candidateId) =>
              Effect.suspend(() => {
                calls.push(['accept', to, candidateId]);
                return respond.accept();
              }),
          })
        )
      ),
      Layer.provideMerge(TestClock.layer())
    )
  );
  onTestFinished(() => runtime.dispose());
  return {
    calls,
    job,
    respond,
    tick: (duration: number) => runtime.runPromise(TestClock.adjust(duration)),
    run: (isStopping?: () => boolean) =>
      runtime.runPromise(PictureImports.use((imports) => imports.run(isStopping))),
  };
}
const rejected = () => Effect.succeed({ _tag: 'Rejected', message: 'Removed' } as const);

describe('One step of a picture import', capabilityTests, () => {
  it('reserves an attachment and gives Asset time to answer', async () => {
    const test = setup();
    test.respond.begin = () =>
      Effect.succeed({ kind: 'attachment', attachment: attachment(), reserved: true });
    expect(await test.run()).toEqual({ failed: 0 });
    expect(test.calls).toEqual([]);
    expect(test.job()).toMatchObject({ status: 'pending', attempts: 1, nextAttemptAt: 1000 });
  });

  it('submits the canonical picture and expects its Source before accepting it', async () => {
    const test = setup();
    expect(await test.run()).toEqual({ failed: 0 });
    expect(test.calls).toEqual([
      ['download', 'https://img.clerk.com/owner'],
      ['canonicalize', { profileId: 'owner' }, 'source'],
      ['submit', target, 'canonical'],
      [
        'expect',
        { profileId: 'owner' },
        'attachment',
        { candidateId: 'candidate', intentId: 'attachment' },
      ],
      ['accept', target, 'candidate'],
    ]);
    expect(test.job()).toMatchObject({ status: 'pending', attempts: 0 });
  });

  it('repeats only the acceptance of an expected Source', async () => {
    const test = setup();
    test.respond.begin = () => Effect.succeed(found(acceptingSource));
    expect(await test.run()).toEqual({ failed: 0 });
    expect(test.calls).toEqual([['accept', target, 'candidate']]);
  });

  it.each([
    { name: 'the Asset', current: attachment() },
    { name: 'the confirmation', current: acceptingSource },
  ])(
    'waits for $name ever longer without using up attempts or reporting a problem',
    async ({ current }) => {
      const test = setup();
      test.respond.begin = () => Effect.succeed(found(current));
      const delays: number[] = [];
      let now = 0;
      for (let step = 0; step < 50; step++) {
        expect(await test.run()).toEqual({ failed: 0 });
        const delay = test.job().nextAttemptAt - now;
        delays.push(delay);
        now += delay;
        await test.tick(delay);
      }
      expect(delays.slice(0, 8)).toEqual([1000, 1000, 2000, 4000, 8000, 16_000, 32_000, 60_000]);
      expect(Math.max(...delays)).toBe(60_000);
      expect(test.job()).toMatchObject({ status: 'pending', attempts: 0 });
    }
  );

  it.each<{ name: string; arrange: (test: ReturnType<typeof setup>) => void }>([
    {
      name: 'the owner has a picture or chose one',
      arrange: (test) => {
        test.respond.begin = () => Effect.succeed({ kind: 'conflict' });
      },
    },
    {
      name: 'Clerk no longer has the picture',
      arrange: (test) => {
        test.respond.download = rejected;
      },
    },
    {
      name: 'the picture is unusable',
      arrange: (test) => {
        test.respond.canonicalize = () =>
          Effect.succeed({ _tag: 'Rejected', reason: 'invalid-picture', message: 'Unsupported' });
      },
    },
    {
      name: 'Asset refuses the picture itself',
      arrange: (test) => {
        test.respond.submit = () => Effect.succeed({ _tag: 'Refused', lasting: true });
      },
    },
  ])('ends for good when $name', async ({ arrange }) => {
    const test = setup();
    arrange(test);
    expect(await test.run()).toEqual({ failed: 0 });
    expect(test.calls.at(-1)).toEqual(['end', 'owner']);
    expect(test.job().status).toBe('complete');
    const steps = test.calls.length;
    await test.tick(3_600_000);
    await test.run();
    expect(test.calls).toHaveLength(steps);
  });

  it.each<{ name: string; arrange: (test: ReturnType<typeof setup>) => void }>([
    {
      name: 'the upload',
      arrange: (test) => {
        test.respond.submit = () => Effect.succeed({ _tag: 'Refused', lasting: false });
      },
    },
    {
      name: 'the acceptance',
      arrange: (test) => {
        test.respond.accept = () => Effect.succeed('refused');
      },
    },
  ])('gives up an Asset that refuses $name and tries another', async ({ arrange }) => {
    const test = setup();
    arrange(test);
    expect(await test.run()).toEqual({ failed: 0 });
    expect(test.calls.at(-1)).toEqual(['cancel', { profileId: 'owner' }, 'attachment']);
    expect(test.job()).toMatchObject({ status: 'retrying', attempts: 1, nextAttemptAt: 1000 });
  });

  it('accepts nothing once the attachment stopped expecting a Source', async () => {
    const test = setup();
    test.respond.expect = () => Effect.succeed({ kind: 'conflict' });
    expect(await test.run()).toEqual({ failed: 0 });
    expect(test.calls).not.toContainEqual(expect.arrayContaining(['accept']));
    expect(test.job()).toMatchObject({ status: 'retrying', attempts: 1 });
  });

  it.each<{ name: string; arrange: (test: ReturnType<typeof setup>) => void }>([
    {
      name: 'Clerk',
      arrange: (test) => {
        test.respond.download = () => unavailable('download-picture');
      },
    },
    {
      name: 'Asset',
      arrange: (test) => {
        test.respond.submit = () => unavailable('submit-picture');
      },
    },
    {
      name: 'the picture codec',
      arrange: (test) => {
        test.respond.canonicalize = () =>
          Effect.fail(new PictureUnavailable({ operation: 'process-picture', cause: null }));
      },
    },
    {
      name: 'the attachment store',
      arrange: (test) => {
        test.respond.begin = () =>
          Effect.fail(new AttachmentFailure({ operation: 'transition', cause: null }));
      },
    },
  ])('retries with a longer delay while $name is unavailable, then continues', async (c) => {
    const test = setup();
    const working = { ...test.respond };
    c.arrange(test);
    const delays: number[] = [];
    let now = 0;
    for (let step = 0; step < 14; step++) {
      expect(await test.run()).toEqual({ failed: 1 });
      expect(test.job()).toMatchObject({ status: 'retrying', attempts: step + 1 });
      delays.push(test.job().nextAttemptAt - now);
      now = test.job().nextAttemptAt;
      await test.tick(delays[step] ?? 0);
    }
    expect(delays).toEqual([...Array.from({ length: 12 }, (_, i) => 1000 * 2 ** i), 3.6e6, 3.6e6]);
    Object.assign(test.respond, working);
    expect(await test.run()).toEqual({ failed: 0 });
    expect(test.calls.at(-1)).toEqual(['accept', target, 'candidate']);
  });

  it('gives up after an outage of about a day', async () => {
    const test = setup();
    test.respond.download = () => unavailable('download-picture');
    let now = 0;
    while (test.job().status !== 'complete') {
      expect(await test.run()).toEqual({ failed: 1 });
      const delay = Math.max(0, test.job().nextAttemptAt - now);
      now += delay;
      await test.tick(delay);
    }
    expect(now / 3_600_000).toBeGreaterThan(20);
    expect(now / 3_600_000).toBeLessThan(28);
    expect(test.calls.filter((call) => Array.isArray(call) && call[0] === 'download')).toHaveLength(
      36
    );
  });

  it('ends a job whose attempts were all interrupted without touching its source', async () => {
    const test = setup();
    test.job().attempts = 36;
    expect(await test.run()).toEqual({ failed: 0 });
    expect(test.calls).toEqual([['end', 'owner']]);
  });
});

describe('A batch of picture imports', capabilityTests, () => {
  it('continues after a claim fails and reports it', async () => {
    const test = setup(['a_failed', 'b_healthy']);
    test.respond.download = rejected;
    test.respond.claim = (id) => (id === 'a_failed' ? unavailable('claim-import') : Effect.void);
    expect(await test.run()).toEqual({ failed: 1 });
    expect(test.job('a_failed')).toMatchObject({ status: 'pending', attempts: 0 });
    expect(test.job('b_healthy').status).toBe('complete');
  });

  it('leaves a job to its lease when its outcome cannot be recorded', async () => {
    const test = setup(['a_failed', 'b_healthy']);
    test.respond.download = rejected;
    test.respond.settle = (id) => (id === 'a_failed' ? unavailable('end-import') : Effect.void);
    expect(await test.run()).toEqual({ failed: 1 });
    expect(test.job('a_failed')).toMatchObject({ status: 'pending', leaseUntil: leaseDurationMs });
    expect(test.job('b_healthy').status).toBe('complete');
  });

  it('reaches jobs behind a full page of failing claims, then starts over', async () => {
    const poisoned = Array.from({ length: 100 }, (_, i) => `a_${String(i).padStart(3, '0')}`);
    const test = setup([...poisoned, 'b_healthy']);
    test.respond.download = rejected;
    test.respond.claim = (id) => (id.startsWith('a_') ? unavailable('claim-import') : Effect.void);
    expect(await test.run()).toEqual({ failed: 100 });
    expect(await test.run()).toEqual({ failed: 0 });
    expect(test.job('b_healthy').status).toBe('complete');
    test.respond.claim = () => Effect.void;
    expect(await test.run()).toEqual({ failed: 0 });
    expect(test.job('a_000').status).toBe('complete');
  });

  it('starts each lease when its own work starts', async () => {
    const test = setup(['a_slow', 'b_next']);
    const leases: number[] = [];
    test.respond.download = (url) =>
      Effect.gen(function* () {
        if (url.endsWith('a_slow')) yield* TestClock.adjust(120_000);
        else leases.push(test.job('b_next').leaseUntil);
        return { _tag: 'Rejected', message: 'Removed' } as const;
      });
    await test.run();
    expect(leases).toEqual([120_000 + leaseDurationMs]);
  });

  it('stops between jobs', async () => {
    const test = setup(['a_first', 'b_second']);
    expect(await test.run(() => test.calls.length > 0)).toEqual({ failed: 0 });
    expect(test.job('a_first').nextAttemptAt).toBeGreaterThan(0);
    expect(test.job('b_second').nextAttemptAt).toBe(0);
    expect(await test.run(() => true)).toEqual({ failed: 0 });
    expect(test.job('b_second').nextAttemptAt).toBe(0);
  });
});
