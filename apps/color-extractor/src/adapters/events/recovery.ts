import { randomUUID } from 'node:crypto';
import { decodeQuarantineReplay } from '@wallpaperdb/asset-core/quarantine';
import {
  ASSET_ANALYSIS_INPUT_ACCEPTED_SUBJECT,
  ASSET_CAPABILITIES_SUBJECT,
  WALLPAPER_DELETED_SUBJECT,
} from '@wallpaperdb/events/schemas';
import { Data } from 'effect';
import { connect } from 'nats';
import { z } from 'zod';
import { quarantineStream } from './quarantine.js';

class RecoveryRefusedError extends Data.TaggedError('RecoveryRefusedError')<{
  readonly message: string;
}> {}
const manifestSchema = z.object({ sequences: z.array(z.number().int().positive()).max(1024) });

/** The stream each recoverable subject belongs to. Uploads have no recovery. */
const streamOf = new Map([
  [ASSET_ANALYSIS_INPUT_ACCEPTED_SUBJECT, 'asset'],
  [ASSET_CAPABILITIES_SUBJECT, 'asset'],
  [WALLPAPER_DELETED_SUBJECT, 'wallpaper'],
] as const);
type RecoverableSubject = Parameters<typeof streamOf.get>[0];
export const isRecoverable = (subject: string): subject is RecoverableSubject =>
  [...streamOf.keys()].some((known) => known === subject);

/** Offers a quarantined analysis input or deletion to every consumer again, with a fresh set of
 * attempts. The quarantine record stays. A finished analysis replays its recorded measurements, and
 * repeating a deletion changes nothing. */
export async function recoverQuarantined(options: {
  readonly url: string;
  readonly streams: { readonly asset: string; readonly wallpaper: string };
  readonly sequence: number;
}) {
  const connection = await connect({ servers: options.url, timeout: 5000 });
  try {
    const manager = await connection.jetstreamManager({ timeout: 5000 });
    const record = await manager.streams.getMessage(quarantineStream, { seq: options.sequence });
    const subject = record.header.get('ce-originalsubject');
    const owner = isRecoverable(subject) ? streamOf.get(subject) : undefined;
    if (!owner)
      throw new RecoveryRefusedError({
        message: 'The record is not an analysis input or a deletion',
      });
    const chunks: Uint8Array[] = [];
    if (record.header.get('ce-type').endsWith('.quarantine-manifest'))
      for (const seq of manifestSchema.parse(record.json()).sequences)
        chunks.push((await manager.streams.getMessage(quarantineStream, { seq })).data);
    const { data, headers } = decodeQuarantineReplay(
      { data: record.data, headers: record.header },
      chunks
    );
    const ack = await connection.jetstream({ timeout: 5000 }).publish(subject, data, {
      headers,
      msgID: `recovery:${randomUUID()}`,
      expect: { streamName: options.streams[owner] },
    });
    return { recovered: options.sequence, sequence: ack.seq };
  } finally {
    await connection.close();
  }
}
