import {
  CONTRIBUTOR_ERASED_SUBJECT,
  CONTRIBUTOR_ERASURE_STREAM,
} from '@wallpaperdb/events/schemas';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startErasureStack } from './helpers/erasure-stack.js';
import { serviceCompositionTests } from './helpers/tags.js';

const waiting = { timeout: 20_000 };

describe('User erasure across services', { ...serviceCompositionTests, timeout: 90_000 }, () => {
  let stack: Awaited<ReturnType<typeof startErasureStack>>;
  beforeAll(async () => {
    stack = await startErasureStack();
  }, 90_000);
  afterAll(() => stack?.close());

  it('completes only after Wallpaper, Asset and Clerk confirmed, through refusals, repeats and restarts', async () => {
    let server = await stack.startUser();
    const profile = await server.inject({
      method: 'POST',
      url: '/profile/me/ensure',
      headers: stack.as('user_private'),
    });
    expect(profile.statusCode).toBe(200);
    const attach = async (key: string) => {
      const response = await server.inject({
        method: 'POST',
        url: '/profile/me/picture-attachments',
        headers: { ...stack.as('user_private'), 'idempotency-key': key },
        payload: { expectedVersion: 1 },
      });
      expect(response.statusCode).toBe(202);
      return response.json<{ attachmentId: string }>().attachmentId;
    };
    await stack.fixture.call('start-commands');
    await attach('created');
    await expect.poll(stack.liveAssets, waiting).toBe(1);
    // From here Asset is down: a second creation and every erasure command wait for it.
    await stack.fixture.call('stop-commands');
    const pending = await attach('pending');
    await expect
      .poll(
        () =>
          stack.user
            .sql`select status from picture_attachment_outbox where attachment_id = ${pending}`,
        waiting
      )
      .toEqual([{ status: 'published' }]);

    const erased = await server.inject({
      method: 'POST',
      url: '/profile/me/erasure',
      headers: stack.as('user_private'),
    });
    expect(erased.statusCode).toBe(202);
    const { receiptToken } = erased.json<{ receiptToken: string }>();
    const receipt = async () => {
      const response = await server.inject({ url: `/erasure-status/${receiptToken}` });
      expect(response.statusCode).toBe(200);
      return response.json();
    };
    expect(await receipt()).toMatchObject({
      status: 'in-progress',
      stages: {
        wallpapers: { state: 'in-progress' },
        assets: { state: 'in-progress' },
        clerk: { state: 'in-progress' },
      },
    });

    const entry = { profileId: 'user_private', startedAt: expect.any(String) };
    await expect.poll(stack.ledgerEntries, waiting).toEqual([entry]);

    // Wallpaper loses the first command; the next attempt is a new occurrence of the same command.
    const lost = await stack.receive();
    expect(lost.data.contributorId).toBe('user_private');
    server = await stack.restartUser();
    await stack.makeDue('wallpapers');
    const repeated = await stack.receive();
    expect(repeated.data).toEqual(lost.data);
    expect(repeated.id).not.toBe(lost.id);
    expect(repeated.correlationid).toBe(lost.correlationid);
    const { data, ...envelope } = repeated;
    expect(JSON.stringify([envelope, data.commandId])).not.toContain('private');
    await stack.confirm(repeated, 3);
    await stack.confirm(repeated, 3);
    await expect
      .poll(async () => (await receipt()).stages.wallpapers, waiting)
      .toEqual({ state: 'deleted', deletedCount: 3 });

    // Asset refuses the command, as it does without the erase-owner grant.
    await expect
      .poll(async () => (await stack.openCommands('assets'))[0]?.attempts, waiting)
      .toBeGreaterThan(0);
    const [refused] = await stack.openCommands('assets');
    if (!refused) throw new Error('Missing Asset command');
    await stack.operator.jetstream().publish(
      'asset.results.user',
      JSON.stringify({
        specversion: '1.0',
        id: 'refusal',
        source: 'https://wallpaperdb/asset',
        type: 'asset.command.result',
        time: new Date().toISOString(),
        datacontenttype: 'application/json',
        causationsource: 'https://wallpaperdb/user',
        causationid: `${refused.id}:0`,
        correlationid: refused.id,
        data: {
          commandId: refused.id,
          applicationReference: refused.id,
          assetId: null,
          outcome: 'rejected',
          reason: 'forbidden-operation',
        },
      })
    );
    await expect
      .poll(async () => (await stack.openCommands('assets'))[0]?.id, waiting)
      .not.toBe(refused.id);

    await stack.fixture.call('start-commands');
    await stack.makeDue('assets');
    await expect.poll(async () => (await receipt()).stages.assets.state, waiting).toBe('withdrawn');
    expect(await stack.liveAssets()).toBe(0);
    await expect
      .poll(() => stack.user.sql`select id from picture_attachment_intents`, waiting)
      .toHaveLength(0);
    expect((await receipt()).status).toBe('in-progress');

    // Clerk answers last, so each service has to confirm once more.
    stack.clerk.available = true;
    await stack.user.sql`update profile_erasures set next_attempt_at = now()`;
    const last = await stack.receive();
    expect(last.data.commandId).not.toBe(repeated.data.commandId);
    expect(last.correlationid).toBe(repeated.correlationid);
    await expect
      .poll(async () => (await receipt()).stages.clerk, waiting)
      .toEqual({ state: 'deleted' });
    expect((await receipt()).status).toBe('in-progress');
    server = await stack.restartUser();
    await stack.confirm(last, 1);
    await expect.poll(async () => (await receipt()).status, waiting).toBe('completed');
    expect(await receipt()).toMatchObject({
      stages: { wallpapers: { deletedCount: 4 }, searchIndex: { state: 'requested' } },
      copiesExpireAt: null,
    });
    expect(await stack.ledgerEntries()).toEqual([entry, entry]);
    expect(await stack.user.sql`select * from erasure_commands`).toEqual([]);
    expect(
      JSON.stringify(await stack.user.sql`select * from erasure_receipt_tokens`)
    ).not.toContain(receiptToken);
  });

  it('quarantines a reference to an answer that it cannot read', async () => {
    await stack.restartUser();
    const { seq } = await stack.wallpaper
      .jetstream()
      .publish(CONTRIBUTOR_ERASED_SUBJECT, 'private');
    await expect
      .poll(
        () => stack.user.sql`select payload, reason from picture_attachment_quarantine`,
        waiting
      )
      .toEqual([
        {
          payload: JSON.stringify({ stream: CONTRIBUTOR_ERASURE_STREAM, sequence: seq }),
          reason: 'invalid-erasure',
        },
      ]);
  });
});
