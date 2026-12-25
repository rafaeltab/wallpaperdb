import * as OtelTracer from '@effect/opentelemetry/OtelTracer';
import { context, propagation, trace } from '@opentelemetry/api';
import { Data, Effect, Layer, Option } from 'effect';
import { z } from 'zod';
import {
  type AssetPicture,
  AssetPictures,
  PictureImportUnavailable,
} from '../../capabilities/picture-imports/index.js';
import { monitorDependency } from '../observations/index.js';

class AssetAnswerError extends Data.TaggedError('AssetAnswerError')<{
  readonly message: string;
}> {}
interface Options {
  readonly origin: string;
  readonly token: string;
  /** Bounds each call. */
  readonly timeoutMs: number;
}
const refused = (lasting: boolean) => ({ _tag: 'Refused' as const, lasting });
const candidateSchema = z.object({
  candidateId: z.string().min(1).max(256),
  status: z.string(),
  reason: z.string().optional(),
});
type Answer =
  | { readonly kind: 'candidate'; readonly candidate: z.infer<typeof candidateSchema> }
  | { readonly kind: 'refused'; readonly status: number };

/** Asset gave a verdict on this Asset or picture. Every other failure is worth a repeat. */
const verdicts = [404, 409, 413, 422];
/** The verdicts about the picture itself. */
const pictureVerdicts = [413, 422];
/** Rejections that only mean the upload took too long. */
const expiries = ['candidate-expired', 'temporary-input-expired'];

async function readAnswer(response: Response): Promise<Answer> {
  if (verdicts.includes(response.status)) return { kind: 'refused', status: response.status };
  if (!response.ok) throw new AssetAnswerError({ message: `Asset answered ${response.status}` });
  return { kind: 'candidate', candidate: candidateSchema.parse(await response.json()) };
}

/** Calls the Asset service with User's credential for first Sources. */
export function assetPicturesLayer(options: Options) {
  const call = Effect.fnUntraced(function* (
    operation: string,
    method: 'PUT' | 'POST',
    target: AssetPicture,
    path: string,
    body?: Buffer
  ) {
    const headers: Record<string, string> = {
      authorization: `Bearer ${options.token}`,
      'x-owner-subject': target.profileId,
      'x-correlation-id': target.intentId,
      ...(body ? { 'content-type': 'application/octet-stream' } : {}),
    };
    const span = yield* OtelTracer.currentOtelSpan.pipe(Effect.option);
    propagation.inject(
      Option.isSome(span) ? trace.setSpan(context.active(), span.value) : context.active(),
      headers
    );
    const url = `/internal/assets/${encodeURIComponent(target.assetId)}/first-source${path}`;
    return yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(new URL(url, options.origin), {
          method,
          headers,
          ...(body ? { body: new Uint8Array(body) } : {}),
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs)]),
        });
        try {
          return await readAnswer(response);
        } finally {
          if (!response.bodyUsed) await response.body?.cancel();
        }
      },
      catch: (cause) => new PictureImportUnavailable({ operation, cause }),
    }).pipe(
      Effect.tapError((error) =>
        Effect.logError('Asset picture request failed', { operation, cause: error.cause })
      ),
      monitorDependency('asset')
    );
  });
  return Layer.succeed(AssetPictures, {
    submit: Effect.fn('pictures.import.submit')(function* (target: AssetPicture, bytes: Buffer) {
      const answer = yield* call('submit-picture', 'PUT', target, '', bytes);
      if (answer.kind === 'refused') return refused(pictureVerdicts.includes(answer.status));
      const { candidateId, status, reason } = answer.candidate;
      if (status === 'ready' || status === 'accepted')
        return { _tag: 'Ready' as const, candidateId };
      return refused(status === 'rejected' && !expiries.includes(reason ?? ''));
    }),
    accept: Effect.fn('pictures.import.accept')(function* (
      target: AssetPicture,
      candidateId: string
    ) {
      const path = `/${encodeURIComponent(candidateId)}/accept`;
      const answer = yield* call('accept-picture', 'POST', target, path);
      return answer.kind === 'candidate' &&
        !['rejected', 'cancelled'].includes(answer.candidate.status)
        ? 'accepted'
        : 'refused';
    }),
  });
}
