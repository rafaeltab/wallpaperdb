import { randomUUID } from 'node:crypto';
import { decodeQuarantineReplay } from '@wallpaperdb/asset-core/quarantine';
import { ASSET_ANALYSIS_INPUT_ACCEPTED_SUBJECT } from '@wallpaperdb/events/schemas';
import { Data } from 'effect';
import { connect } from 'nats';
import { z } from 'zod';
import { quarantineStream } from './quarantine.js';

class RecoveryRefusedError extends Data.TaggedError('RecoveryRefusedError')<{
  readonly message: string;
}> {}
const manifestSchema = z.object({ sequences: z.array(z.number().int().positive()).max(1024) });

/** Offers one quarantined analysis input to the consumer again, with a fresh set of attempts. The
 * quarantine record stays, and a finished analysis replays its recorded measurements. */
export async function recoverAnalysisInput(options: {
  readonly url: string;
  readonly stream: string;
  readonly sequence: number;
}) {
  const connection = await connect({ servers: options.url, timeout: 5000 });
  try {
    const manager = await connection.jetstreamManager({ timeout: 5000 });
    const record = await manager.streams.getMessage(quarantineStream, { seq: options.sequence });
    if (record.header.get('ce-originalsubject') !== ASSET_ANALYSIS_INPUT_ACCEPTED_SUBJECT)
      throw new RecoveryRefusedError({ message: 'The record is not an analysis input' });
    const chunks: Uint8Array[] = [];
    if (record.header.get('ce-type').endsWith('.quarantine-manifest'))
      for (const seq of manifestSchema.parse(record.json()).sequences)
        chunks.push((await manager.streams.getMessage(quarantineStream, { seq })).data);
    const { data, headers } = decodeQuarantineReplay(
      { data: record.data, headers: record.header },
      chunks
    );
    const ack = await connection
      .jetstream({ timeout: 5000 })
      .publish(ASSET_ANALYSIS_INPUT_ACCEPTED_SUBJECT, data, {
        headers,
        msgID: `recovery:${randomUUID()}`,
        expect: { streamName: options.stream },
      });
    return { recovered: options.sequence, sequence: ack.seq };
  } finally {
    await connection.close();
  }
}
