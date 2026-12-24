import {
  CONTRIBUTOR_ERASED_SUBJECT,
  CONTRIBUTOR_ERASURE_COMMANDS_CONSUMER,
  CONTRIBUTOR_ERASURE_RESULTS_CONSUMER,
  CONTRIBUTOR_ERASURE_STREAM,
  CONTRIBUTOR_ERASURE_WALLPAPER_INBOX,
  ERASE_CONTRIBUTOR_SUBJECT,
} from '@wallpaperdb/events/schemas';
import { AckPolicy, connect, StorageType } from 'nats';

export const contributorErasureCredential = {
  user: 'wallpaper-erasure',
  password: 'erasure-test',
};
export const contributorErasureOperator = { user: 'erasure-operator', pass: 'operator-test' };

/** Wallpaper's side of the account that Asset's broker configuration renders. */
export const contributorErasureAccount = {
  jetstream: 'enabled',
  users: [
    { user: contributorErasureOperator.user, password: contributorErasureOperator.pass },
    {
      ...contributorErasureCredential,
      permissions: {
        publish: {
          allow: [
            CONTRIBUTOR_ERASED_SUBJECT,
            '$JS.API.INFO',
            `$JS.API.CONSUMER.INFO.${CONTRIBUTOR_ERASURE_STREAM}.${CONTRIBUTOR_ERASURE_COMMANDS_CONSUMER}`,
            `$JS.API.CONSUMER.MSG.NEXT.${CONTRIBUTOR_ERASURE_STREAM}.${CONTRIBUTOR_ERASURE_COMMANDS_CONSUMER}`,
            `$JS.ACK.${CONTRIBUTOR_ERASURE_STREAM}.${CONTRIBUTOR_ERASURE_COMMANDS_CONSUMER}.>`,
          ],
        },
        subscribe: { allow: [`${CONTRIBUTOR_ERASURE_WALLPAPER_INBOX}.>`] },
      },
    },
  ],
};

export async function provisionContributorErasure(servers: string) {
  const operator = await connect({ servers, ...contributorErasureOperator });
  try {
    const manager = await operator.jetstreamManager();
    await manager.streams.add({
      name: CONTRIBUTOR_ERASURE_STREAM,
      subjects: [ERASE_CONTRIBUTOR_SUBJECT, CONTRIBUTOR_ERASED_SUBJECT],
      storage: StorageType.File,
    });
    for (const [durable_name, filter_subject] of [
      [CONTRIBUTOR_ERASURE_COMMANDS_CONSUMER, ERASE_CONTRIBUTOR_SUBJECT],
      [CONTRIBUTOR_ERASURE_RESULTS_CONSUMER, CONTRIBUTOR_ERASED_SUBJECT],
    ] as const)
      await manager.consumers.add(CONTRIBUTOR_ERASURE_STREAM, {
        durable_name,
        filter_subject,
        ack_policy: AckPolicy.Explicit,
      });
  } finally {
    await operator.close();
  }
}
