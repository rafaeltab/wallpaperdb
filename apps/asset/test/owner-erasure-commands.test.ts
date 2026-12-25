import type { NatsConnection } from 'nats';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { ProtectedCommandHealth, recoverQuarantine } from '../src/adapters/commands/index.js';
import { parseAuthority } from '../src/authority.js';
import { Lifecycle } from '../src/capabilities/lifecycle/index.js';
import { authorityFixture } from './fixtures/authority.js';
import { startCommandStack } from './fixtures/command-stack.js';
import { serviceCompositionTests } from './helpers/tags.js';

const raw = authorityFixture();
raw.applications.user.allowedOperations.push('erase-owner');
raw.applications.wallpaper.allowedOperations.push('delete');
const authority = parseAuthority(raw);
let stack: Awaited<ReturnType<typeof startCommandStack>>;
let runtime: ReturnType<typeof stack.start>;
beforeAll(async () => {
  stack = await startCommandStack(authority);
  runtime = stack.start();
  await runtime.runPromise(ProtectedCommandHealth);
});
afterAll(async () => {
  await runtime?.dispose();
  await stack?.close();
});

const resultOf = async (application: NatsConnection, id: string, commandId: string) => {
  const consumer = await application.jetstream().consumers.get('ASSET_RESULTS', `results_${id}`);
  for (let index = 0; index < 30; index++) {
    const message = await consumer.next({ expires: 5000 });
    if (!message) throw new Error('Missing command result');
    const event = message.json<{
      type: string;
      data: { commandId: string; assetId?: string };
    }>();
    message.ack();
    if (event.data.commandId === commandId) return { type: event.type, data: event.data };
  }
  throw new Error('Result backlog exceeded bounded test fixture');
};

it(
  'erases Assets created through another application, whose later deletion succeeds, and refuses late creations for that Owner',
  serviceCompositionTests,
  async () => {
    const wallpaper = await stack.connectAs(
      'wallpaper-1',
      'wallpaper-secret',
      '_ASSET_INBOX.wallpaper'
    );
    const envelope = (id: string, type: string, data: object, issuedAt = Date.now()) =>
      JSON.stringify({
        specversion: '1.0',
        id,
        source: 'https://example.test/application',
        type,
        time: new Date(issuedAt).toISOString(),
        datacontenttype: 'application/json',
        data: { commandId: id, applicationReference: 'reference', ...data },
      });
    const createWallpaper = async (commandId: string, ownerSubject: string, issuedAt?: number) => {
      await wallpaper
        .jetstream()
        .publish(
          'asset.commands.wallpaper.create',
          envelope(
            commandId,
            'asset.command.create',
            { assetType: 'wallpaper', ownerSubject },
            issuedAt
          )
        );
      return resultOf(wallpaper, 'wallpaper', commandId);
    };
    const created = await createWallpaper('erase-create', 'erased-owner');
    expect(created.data).toMatchObject({ outcome: 'created' });
    await stack.application
      .jetstream()
      .publish(
        'asset.commands.user.erase-owner',
        envelope('erase-owner', 'asset.command.erase-owner', { ownerSubject: 'erased-owner' })
      );
    expect(await resultOf(stack.application, 'user', 'erase-owner')).toEqual({
      type: 'asset.owner.erased',
      data: { commandId: 'erase-owner', applicationReference: 'reference', deletedAssets: 1 },
    });
    expect(
      await runtime.runPromise(
        Lifecycle.use((service) =>
          service.inspect(
            { namespace: 'clerk-test', subject: 'erased-owner' },
            created.data.assetId ?? ''
          )
        )
      )
    ).toEqual({ kind: 'unavailable' });
    await wallpaper
      .jetstream()
      .publish(
        'asset.commands.wallpaper.delete',
        envelope('erase-delete', 'asset.command.delete', { assetId: created.data.assetId })
      );
    expect((await resultOf(wallpaper, 'wallpaper', 'erase-delete')).data).toMatchObject({
      outcome: 'already-deleted',
      assetId: created.data.assetId,
    });
    expect((await createWallpaper('erase-late', 'erased-owner')).data).toMatchObject({
      outcome: 'rejected',
      assetId: null,
      reason: 'owner-erased',
    });
  }
);

it(
  'refuses a creation that was quarantined for too long when an operator recovers it',
  serviceCompositionTests,
  async () => {
    const event = JSON.stringify({
      specversion: '1.0',
      id: 'recovered-late',
      source: 'https://example.test/application',
      type: 'asset.command.create',
      time: new Date(Date.now() - 11 * 24 * 60 * 60 * 1000).toISOString(),
      datacontenttype: 'application/json',
      data: {
        commandId: 'recovered-late',
        applicationReference: '',
        assetType: 'picture',
        ownerSubject: 'recovered-late-owner',
      },
    });
    const { seq } = await stack.operator.jetstream().publish(
      'asset.quarantine',
      JSON.stringify({
        source: 'https://wallpaperdb/asset',
        type: 'asset.command.quarantined',
        data: {
          subject: 'asset.commands.user.create',
          encoded: Buffer.from(event).toString('base64'),
        },
      })
    );
    await recoverQuarantine(stack.operator, authority, 'user', seq);
    expect((await resultOf(stack.application, 'user', 'recovered-late')).data).toMatchObject({
      outcome: 'rejected',
      assetId: null,
      reason: 'expired-command',
    });
  }
);
