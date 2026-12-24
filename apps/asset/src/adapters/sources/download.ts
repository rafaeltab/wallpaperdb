import { Readable } from 'node:stream';
import { GetObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { SourceStorageError } from './storage-helpers.js';

/** Opens an object whose body and HTTP response end together. The SDK pipes a response that
 * carries a checksum into a separate validating stream. That pipe forwards neither a failed
 * response nor a closed body, so either would hold the read until its lifetime elapses. */
export async function download(client: S3Client, bucket: string, key: string, signal: AbortSignal) {
  const command = new GetObjectCommand({ Bucket: bucket, Key: key });
  let response: Readable | undefined;
  command.middlewareStack.add(
    (next) => async (args) => {
      const result = await next(args);
      const received = result.response;
      if (
        typeof received === 'object' &&
        received !== null &&
        'body' in received &&
        received.body instanceof Readable
      )
        response = received.body;
      return result;
    },
    // Runs closest to the transport, before the SDK wraps the response.
    { step: 'deserialize', priority: 'low', name: 'captureResponse' }
  );
  const object = await client.send(command, { abortSignal: signal });
  if (!(object.Body instanceof Readable))
    throw new SourceStorageError({ message: 'Unavailable Source body' });
  const body = object.Body;
  if (response && response !== body) {
    const source = response;
    source.once('error', (cause) => body.destroy(cause));
    body.once('close', () => source.destroy());
    if (source.errored) body.destroy(source.errored);
  }
  return { body, reclaimed: object.Metadata?.reclaimed === 'true' };
}
