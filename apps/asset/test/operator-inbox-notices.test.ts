import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOperatorInbox } from '@wallpaperdb/scripts/operator-inbox';
import { expect, it } from 'vitest';
import { noticeSchema } from '../src/adapters/commands/notifications.js';
import { drivenAdapterUnitTests } from './helpers/tags.js';

it(
  'sends no notice kind that the local operator inbox refuses',
  drivenAdapterUnitTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'asset-inbox-notices-'));
    const inbox = await createOperatorInbox({ directory, token: 'operator-inbox-token' });
    try {
      inbox.listen(0, '127.0.0.1');
      await once(inbox, 'listening');
      const address = inbox.address();
      if (!address || typeof address === 'string') throw new Error('Missing inbox port');
      const refused: string[] = [];
      for (const kind of noticeSchema.shape.kind.options) {
        const response = await fetch(`http://127.0.0.1:${address.port}/events`, {
          method: 'POST',
          headers: { authorization: 'Bearer operator-inbox-token' },
          body: JSON.stringify({
            id: 'a'.repeat(64),
            applicationId: 'user',
            kind,
            subject: 'asset.notice',
            reason: 'exhausted',
          }),
        });
        await response.body?.cancel();
        if (!response.ok) refused.push(kind);
      }
      expect(refused).toEqual([]);
    } finally {
      inbox.closeAllConnections();
      await new Promise((resolve) => inbox.close(resolve));
      await rm(directory, { recursive: true, force: true });
    }
  }
);
