import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startErasureStack } from './helpers/erasure-stack.js';
import { serviceCompositionTests } from './helpers/tags.js';

const waiting = { timeout: 20_000 };

/** Real databases, broker accounts, Asset and operator process. */
describe('User erasure after a restore', { ...serviceCompositionTests, timeout: 90_000 }, () => {
  let stack: Awaited<ReturnType<typeof startErasureStack>>;
  let directory: string;
  beforeAll(async () => {
    [stack, directory] = await Promise.all([
      startErasureStack(),
      mkdtemp(join(tmpdir(), 'user-restore-')),
    ]);
    await writeFile(
      join(directory, 'workflow.json'),
      JSON.stringify(stack.config.attachmentWorkflow)
    );
  }, 90_000);
  afterAll(async () => {
    await Promise.all([stack?.close(), rm(directory, { recursive: true, force: true })]);
  });

  /** The process that an operator starts, with the settings of the service. */
  const startReplay = (restoredTo: Date) => {
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL('../scripts/erasure-operator.js', import.meta.url)),
        'replay',
        '--restored-to',
        restoredTo.toISOString(),
      ],
      {
        env: {
          ...process.env,
          NODE_ENV: 'test',
          DATABASE_URL: stack.config.databaseUrl,
          NATS_URL: stack.natsUrl,
          USER_ASSET_WORKFLOW_FILE: join(directory, 'workflow.json'),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    let output = '';
    let diagnostics = '';
    child.stdout.on('data', (chunk) => {
      output += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      diagnostics += String(chunk);
    });
    const finished = once(child, 'close').then(([code]) => ({ code, output, diagnostics }));
    return { child, finished };
  };
  /** Runs the replay to its end while Wallpaper confirms every command. */
  const replayWithWallpaper = async (restoredTo: Date) => {
    let answering = true;
    const wallpaper = (async () => {
      while (answering) {
        const command = await stack.receive(1_000).catch(() => null);
        if (command) await stack.confirm(command, 0);
      }
    })();
    const result = await startReplay(restoredTo).finished;
    answering = false;
    await wallpaper;
    return result;
  };
  const profiles = async () =>
    (await stack.user.sql`select id from profiles order by id`).map(({ id }) => id);

  it('erases a restored User again in User, Wallpaper and Asset, also after a crash', async () => {
    stack.clerk.available = true;
    let server = await stack.startUser();
    await stack.fixture.call('start-commands');
    const post = (url: string, id: string, extra = {}) =>
      server.inject({ method: 'POST', url, headers: { ...stack.as(id), ...extra } });
    for (const id of ['user_private', 'user_kept'])
      expect((await post('/profile/me/ensure', id)).statusCode).toBe(200);

    // Each database goes back to a moment of its own: Asset later than User.
    await stack.user.backUp();
    const restoredTo = new Date();
    const attached = await server.inject({
      method: 'POST',
      url: '/profile/me/picture-attachments',
      headers: { ...stack.as('user_private'), 'idempotency-key': 'picture' },
      payload: { expectedVersion: 1 },
    });
    expect(attached.statusCode).toBe(202);
    await expect.poll(stack.liveAssets, waiting).toBe(1);
    await stack.asset.backUp();

    expect((await post('/profile/me/erasure', 'user_private')).statusCode).toBe(202);
    await stack.confirm(await stack.receive(), 1);
    await stack.confirm(await stack.receive(), 0);
    const closed = () =>
      stack.user.sql`select profile_id from profile_erasures where ledger_due_at is null`;
    await expect.poll(closed, waiting).toHaveLength(1);
    expect(await stack.liveAssets()).toBe(0);
    const recorded = await stack.ledgerEntries();
    expect(recorded.map(({ profileId }) => profileId)).toEqual(['user_private', 'user_private']);

    await stack.stopUser();
    await stack.fixture.call('stop-commands');
    await Promise.all([stack.user.restore(), stack.asset.restore()]);
    expect(await profiles()).toEqual(['user_kept', 'user_private']);
    expect(await stack.liveAssets()).toBe(1);
    server = await stack.startUser();
    await stack.fixture.call('start-commands');

    // The operator process dies while Wallpaper still has to answer.
    const crashed = startReplay(restoredTo);
    const lost = await Promise.race([
      stack.receive(),
      crashed.finished.then(({ diagnostics }) => {
        throw new Error(`The replay ended early: ${diagnostics}`);
      }),
    ]);
    expect(lost.data.contributorId).toBe('user_private');
    crashed.child.kill('SIGKILL');
    await crashed.finished;
    expect(await profiles()).toEqual(['user_kept']);
    expect((await post('/profile/me/ensure', 'user_private')).statusCode).toBe(410);

    await stack.confirm(lost, 1);
    const result = await replayWithWallpaper(restoredTo);
    expect(result).toMatchObject({ code: 0 });
    expect(JSON.parse(result.output)).toEqual({ _tag: 'Replayed', erasures: 1 });
    expect(result.output + result.diagnostics).not.toContain('private');
    expect(await stack.liveAssets()).toBe(0);
    expect(await profiles()).toEqual(['user_kept']);
    // The ledger outlives the restore, and the repeated erasure closes again.
    await expect.poll(closed, waiting).toHaveLength(1);
    expect((await stack.ledgerEntries()).length).toBeGreaterThan(recorded.length);

    // Next only Asset goes back, so User still knows the erasure.
    await stack.stopUser();
    await stack.fixture.call('stop-commands');
    await stack.asset.restore();
    expect(await stack.liveAssets()).toBe(1);
    await stack.startUser();
    await stack.fixture.call('start-commands');
    expect(await replayWithWallpaper(restoredTo)).toMatchObject({ code: 0 });
    expect(await stack.liveAssets()).toBe(0);
    const fences = await stack.asset
      .sql`select 1 from erased_owners where owner_subject = 'user_private' and expires_at > now() + interval '13 days'`;
    expect(fences).toHaveLength(1);
  });

  it('refuses a restore to a moment that the ledger does not cover', async () => {
    expect(await startReplay(new Date(Date.now() - 86_400_000)).finished).toEqual({
      code: 1,
      output: `${JSON.stringify({ _tag: 'Refused', reason: 'ledger-too-new' })}\n`,
      diagnostics: '',
    });
  });
});
