import { Effect, ManagedRuntime } from 'effect';
import type { FastifyInstance } from 'fastify';
import { Admission } from '../../../src/capabilities/admission/index.js';
import { createAdmissionLayer, defaultFallbackPolicy } from '../protocols/admission-protocol.js';
import { createTestHttpApp, EmptyCatalogue, httpConfig } from '../protocols/http-fixture.js';
import type { AdmissionDecision, AdmissionDriver } from './types.js';

export interface SharedAdmissionDriverOptions {
  readonly limit?: number;
  readonly windowMs?: number;
}

// Matches inspectOperation's cost for `{ getWallpaper(wallpaperId: "wlpr_probe") { wallpaperId } }` (base 5 + 1 field).
const VALID_PROBE_COST = 6;

class InProcessAdmissionDriver implements AdmissionDriver {
  readonly kind = 'in-process' as const;

  constructor(
    private readonly admission: Admission,
    private readonly disposeRuntime: () => Promise<void>
  ) {}

  private decodeDecision(tag: string): AdmissionDecision {
    if (tag === 'Allowed') return 'Allowed';
    if (tag === 'Limited') return 'Limited';
    throw new Error(`Unexpected in-process admission decision: ${tag}`);
  }

  async admitValid(visitor: string): Promise<AdmissionDecision> {
    const result = await Effect.runPromise(
      this.admission.admit(visitor, { _tag: 'Valid', cost: VALID_PROBE_COST })
    );
    return this.decodeDecision(result._tag);
  }

  async admitInvalid(visitor: string): Promise<AdmissionDecision> {
    const result = await Effect.runPromise(this.admission.admit(visitor, { _tag: 'Rejected' }));
    return this.decodeDecision(result._tag);
  }

  close(): Promise<void> {
    return this.disposeRuntime();
  }
}

class HttpAdmissionDriver implements AdmissionDriver {
  readonly kind = 'http' as const;

  constructor(
    private readonly app: FastifyInstance,
    private readonly disposeRuntime: () => Promise<void>
  ) {}

  async admitValid(visitor: string): Promise<AdmissionDecision> {
    const response = await this.app.inject({
      method: 'POST',
      url: '/graphql',
      remoteAddress: visitor,
      payload: { query: '{ getWallpaper(wallpaperId: "wlpr_probe") { wallpaperId } }' },
    });
    if (response.statusCode === 200) return 'Allowed';
    if (response.statusCode === 429) return 'Limited';
    throw new Error(`Unexpected HTTP status for valid admission request: ${response.statusCode}`);
  }

  async admitInvalid(visitor: string): Promise<AdmissionDecision> {
    const response = await this.app.inject({
      method: 'POST',
      url: '/graphql',
      remoteAddress: visitor,
      payload: { query: '{ invalid syntax' },
    });
    if (response.statusCode === 400) return 'Allowed';
    if (response.statusCode === 429) return 'Limited';
    throw new Error(`Unexpected HTTP status for invalid admission request: ${response.statusCode}`);
  }

  async close(): Promise<void> {
    await this.app.close();
    await this.disposeRuntime();
  }
}

async function buildAdmission(options: SharedAdmissionDriverOptions) {
  const built = createAdmissionLayer({
    enabled: true,
    limit: options.limit ?? 100,
    windowMs: options.windowMs ?? 60_000,
    fallback: defaultFallbackPolicy,
  });
  const runtime = ManagedRuntime.make(built.layer);
  const admission = await runtime.runPromise(Admission);
  return { admission, dispose: () => runtime.dispose() };
}

export async function createInProcessAdmissionDriver(
  options: SharedAdmissionDriverOptions = {}
): Promise<AdmissionDriver> {
  const { admission, dispose } = await buildAdmission(options);
  return new InProcessAdmissionDriver(admission, dispose);
}

export async function createHttpAdmissionDriver(
  options: SharedAdmissionDriverOptions = {}
): Promise<AdmissionDriver> {
  const { admission, dispose } = await buildAdmission(options);
  try {
    const app = await createTestHttpApp(
      { ...httpConfig, quotaCapacity: options.limit ?? 100 },
      { admission, catalogue: new EmptyCatalogue() }
    );
    return new HttpAdmissionDriver(app, dispose);
  } catch (error) {
    await dispose();
    throw error;
  }
}
