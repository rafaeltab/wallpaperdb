import { createHash, timingSafeEqual } from 'node:crypto';
import * as OtelTracer from '@effect/opentelemetry/OtelTracer';
import { context, propagation, trace } from '@opentelemetry/api';
import { Data, Effect, Layer, Option } from 'effect';
import {
  AnalysisInputs,
  type AnalysisRequest,
  type InputState,
} from '../../capabilities/analysis/index.js';
import { ExtractionUnavailable } from '../../capabilities/extraction/index.js';

class AssetInputError extends Data.TaggedError('AssetInputError')<{
  readonly message: string;
}> {}
interface Options {
  readonly origin: string;
  readonly token: string;
  readonly timeoutMs?: number;
}
// The largest Source an Asset admits for a wallpaper; enforced without trusting its headers.
const maxInputBytes = 50 * 1024 * 1024;

/** Answers that end the analysis. Every other failure is worth another attempt. */
function stateOf(status: number): InputState | undefined {
  if (status === 200) return 'available';
  if (status === 410) return 'unavailable';
  if (status === 403) return 'deleted';
  return undefined;
}
function verifyBinding(response: Response, request: AnalysisRequest) {
  if (
    response.headers.get('x-asset-id') !== request.assetId ||
    response.headers.get('x-source-id') !== request.sourceId
  )
    throw new AssetInputError({ message: 'Asset answered with another Source' });
}
async function readVerified(response: Response) {
  if (!response.body) throw new AssetInputError({ message: 'Asset returned no bytes' });
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxInputBytes) throw new AssetInputError({ message: 'Source exceeds 50 MiB' });
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, size);
  const digest = Buffer.from(createHash('sha256').update(bytes).digest('hex'));
  const expected = Buffer.from(response.headers.get('x-content-sha256') ?? '');
  if (digest.length !== expected.length || !timingSafeEqual(digest, expected))
    throw new AssetInputError({ message: 'Source bytes differ from their recorded digest' });
  return bytes;
}

/** Reads the one Source each input identity is bound to from the Asset service. */
export function assetAnalysisInputsLayer(options: Options) {
  const call = Effect.fnUntraced(function* <A>(
    method: 'GET' | 'HEAD',
    request: AnalysisRequest,
    receive: (response: Response, state: InputState) => Promise<A>
  ) {
    const headers: Record<string, string> = { authorization: `Bearer ${options.token}` };
    const span = yield* OtelTracer.currentOtelSpan.pipe(Effect.option);
    propagation.inject(
      Option.isSome(span) ? trace.setSpan(context.active(), span.value) : context.active(),
      headers
    );
    const operation = method === 'GET' ? 'read-analysis-input' : 'check-analysis-input';
    return yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(
          new URL(
            `/internal/analysis-inputs/${encodeURIComponent(request.analysisInputId)}`,
            options.origin
          ),
          {
            method,
            headers,
            redirect: 'error',
            signal: AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs ?? 60_000)]),
          }
        );
        try {
          const state = stateOf(response.status);
          if (!state) throw new AssetInputError({ message: `Asset answered ${response.status}` });
          if (state === 'available') verifyBinding(response, request);
          return await receive(response, state);
        } finally {
          if (!response.bodyUsed) await response.body?.cancel();
        }
      },
      catch: (cause) => new ExtractionUnavailable({ operation, cause }),
    }).pipe(
      Effect.tapError((error) =>
        Effect.logError('Analysis input request failed', { operation, cause: error.cause })
      )
    );
  });
  return Layer.succeed(AnalysisInputs, {
    read: Effect.fn('color-analysis.input.read')(function* (request: AnalysisRequest) {
      return yield* call('GET', request, async (response, state) =>
        state === 'available' ? { state, bytes: await readVerified(response) } : { state }
      );
    }),
    state: Effect.fn('color-analysis.input.state')(function* (request: AnalysisRequest) {
      return yield* call('HEAD', request, async (_response, state) => state);
    }),
  });
}
