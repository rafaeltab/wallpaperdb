import { type DeliveryProblem, deliveryProblem } from '..';

const assetUrl = import.meta.env.VITE_ASSET_URL || '/asset';

/** Reference facts of the original that Asset delivers by default. Null means unknown. */
interface OriginalFacts {
  /** An original with an unknown fact is only delivered unchanged. */
  readonly readiness: 'ready' | 'original-only';
  readonly width: number;
  readonly height: number;
  readonly format: 'jpg' | 'png' | 'webp' | 'avif' | 'gif';
  readonly motion: 'static' | 'animated';
  readonly range: 'sdr' | 'hdr' | null;
  readonly gamut: 'srgb' | 'p3' | 'rec2020' | null;
  readonly depth:
    | { readonly kind: 'single'; readonly bits: number }
    | { readonly kind: 'gain-map'; readonly baseBits: number; readonly mapBits: number }
    | null;
  readonly alpha: 'opaque' | 'binary' | 'fractional' | null;
}

async function problemOf(response: Response): Promise<DeliveryProblem> {
  const document: { type?: unknown } | null = await response.json().catch(() => null);
  const retryAfter = Number(response.headers.get('Retry-After') ?? Number.NaN);
  return deliveryProblem({
    status: response.status,
    type: typeof document?.type === 'string' ? document.type : undefined,
    retryAfterSeconds: Number.isFinite(retryAfter) ? retryAfter : undefined,
  });
}

/** Why the browser couldn't load an image. Undefined when Asset does deliver it. */
export async function checkDelivery(
  url: string,
  signal: AbortSignal
): Promise<DeliveryProblem | undefined> {
  try {
    const response = await fetch(url, { signal });
    if (!response.ok) return await problemOf(response);
    await response.body?.cancel();
    return undefined;
  } catch {
    return deliveryProblem();
  }
}

export class OriginalFactsUnavailable extends Error {
  readonly problem: DeliveryProblem;
  constructor(problem: DeliveryProblem) {
    super(`Original facts are not readable: ${problem.kind}`);
    this.problem = problem;
  }
}

export async function readOriginalFacts(
  assetId: string,
  signal: AbortSignal
): Promise<OriginalFacts> {
  let problem = deliveryProblem();
  try {
    const response = await fetch(`${assetUrl}/assets/${encodeURIComponent(assetId)}/metadata`, {
      signal,
    });
    if (response.ok) return await response.json();
    problem = await problemOf(response);
  } catch {
    // A connection that breaks at any point is temporary.
  }
  throw new OriginalFactsUnavailable(problem);
}
