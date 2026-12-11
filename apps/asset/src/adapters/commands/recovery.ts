import { randomUUID } from 'node:crypto';
import { Data } from 'effect';
import type { NatsConnection } from 'nats';
import { z } from 'zod';
import type { Authority } from '../../authority.js';
import { type CommandRoute, decodeAssetCommand } from './transport.js';
import { noticeSchema } from './notifications.js';

class QuarantineRecoveryError extends Data.TaggedError('QuarantineRecoveryError')<{
  readonly message: string;
}> {}

type Application = Authority['applications'][string];

const quarantineRecordSchema = z.object({
  source: z.literal('https://wallpaperdb/asset'),
  type: z.enum(['asset.command.quarantined', 'asset.notification.quarantined']),
  data: z.object({ subject: z.string(), encoded: z.string().max(32768) }),
});

interface ReplayTarget {
  readonly application: Application;
  readonly applicationId: string;
  readonly subject: string;
  readonly bytes: Buffer;
}

/** Each quarantine type must prove its payload is replayable before it is republished. */
const assertReplayable: Record<
  z.infer<typeof quarantineRecordSchema>['type'],
  (target: ReplayTarget) => void
> = {
  'asset.notification.quarantined': ({ subject, bytes }) => {
    if (subject !== 'asset.operator.notifications')
      throw new QuarantineRecoveryError({ message: 'Invalid notification recovery target' });
    noticeSchema.parse(JSON.parse(bytes.toString('utf8')));
  },
  'asset.command.quarantined': ({ application, applicationId, subject, bytes }) => {
    const routes: CommandRoute[] = [
      { subject: application.createSubject, applicationId, operation: 'create' },
      { subject: application.deleteSubject, applicationId, operation: 'delete' },
    ];
    if (decodeAssetCommand(routes, subject, bytes).kind !== 'command')
      throw new QuarantineRecoveryError({
        message: 'Quarantined command needs correction before replay',
      });
  },
};

function requireRecoveryRequest(
  authority: Authority,
  applicationId: string,
  sequence: number
): Application {
  const application = Object.hasOwn(authority.applications, applicationId)
    ? authority.applications[applicationId]
    : undefined;
  if (!application || !Number.isSafeInteger(sequence) || sequence < 1)
    throw new QuarantineRecoveryError({
      message: 'A configured application and quarantine sequence are required',
    });
  return application;
}

/** Rejects non-canonical base64, which Buffer would otherwise decode leniently. */
function decodeCanonicalBase64(encoded: string): Buffer {
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded)
    throw new QuarantineRecoveryError({ message: 'Invalid quarantine encoding' });
  return bytes;
}

/** This operation requires scoped operator credentials; no HTTP route exposes it. */
export async function recoverQuarantine(
  connection: NatsConnection,
  authority: Authority,
  applicationId: string,
  sequence: number
) {
  const application = requireRecoveryRequest(authority, applicationId, sequence);
  const manager = await connection.jetstreamManager();
  const record = await manager.streams.getMessage('ASSET_QUARANTINE', { seq: sequence });
  const { type, data } = quarantineRecordSchema.parse(JSON.parse(record.string()));
  const bytes = decodeCanonicalBase64(data.encoded);
  assertReplayable[type]({ application, applicationId, subject: data.subject, bytes });
  return connection.jetstream().publish(data.subject, bytes, {
    msgID: `operator-recovery:${randomUUID()}`,
    timeout: 5000,
  });
}
