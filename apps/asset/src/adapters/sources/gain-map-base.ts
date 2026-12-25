import { join } from 'node:path';
import type { RenditionProcessingJob } from '../../capabilities/sources/index.js';

/** The argument of the worker that writes a gain-map JPEG's authored SDR base as WebP. */
export function gainMapBaseArgument(
  job: RenditionProcessingJob,
  dir: string,
  maxOutputBytes: number
) {
  const { sourceFacts } = job;
  return JSON.stringify({
    sourceByteLength: sourceFacts.byteLength,
    sourceDigest: sourceFacts.digest,
    sourceWidth: sourceFacts.width,
    sourceHeight: sourceFacts.height,
    width: job.width,
    height: job.height,
    framing: job.framing === 'cover' || job.framing === 'fill' ? job.framing : 'proportional',
    convert: job.gamutOperation === 'convert',
    maxOutputBytes,
    outputPath: join(dir, 'output'),
  });
}
