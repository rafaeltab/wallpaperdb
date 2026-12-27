import { Effect, Exit, Redacted, Schema, Scope } from 'effect';
import type { FastifyInstance } from 'fastify';
import type { Backfills } from '../../../src/capabilities/backfill/index.js';
import {
  backfillOperator,
  createInProcessBackfill,
  defaultOperatorToken,
} from '../protocols/backfill-protocol.js';
import { createTestHttpApp, httpConfig } from '../protocols/http-fixture.js';
import type {
  BackfillOperatorDriver,
  BackfillOperatorStatus,
  BackfillStartOutcome,
} from './types.js';

const HttpStatusSchema = Schema.Struct({
  catalogue: Schema.Literals(['complete', 'backfilling', 'catching-up']),
  backfills: Schema.Array(
    Schema.Struct({
      source: Schema.String,
      required: Schema.Boolean,
      state: Schema.Literals(['not-started', 'running', 'completed', 'failed']),
    })
  ),
});

export interface BackfillOperatorDriverOptions {
  readonly required?: readonly string[];
}

async function buildBackfillCapability(options: BackfillOperatorDriverOptions = {}) {
  const scope = await Effect.runPromise(Scope.make());
  const { backfills } = await Effect.runPromise(
    createInProcessBackfill({
      required: options.required ?? [],
      read: () => Effect.never,
    }).pipe(Scope.provide(scope))
  );
  return {
    backfills,
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}

class InProcessBackfillOperatorDriver implements BackfillOperatorDriver {
  readonly kind = 'in-process' as const;

  constructor(
    private readonly backfills: Backfills,
    private readonly disposeScope: () => Promise<void>
  ) {}

  async status(): Promise<BackfillOperatorStatus> {
    const [catalogue, entries] = await Effect.runPromise(
      Effect.all([this.backfills.catalogue(), this.backfills.status(backfillOperator)])
    );
    return {
      catalogue,
      backfills: entries.map((entry) => ({
        source: entry.source,
        required: entry.required,
        state: entry.run?.state ?? 'not-started',
      })),
    };
  }

  async start(source: string): Promise<BackfillStartOutcome> {
    const result = await Effect.runPromise(this.backfills.start(backfillOperator, source));
    return result._tag;
  }

  close(): Promise<void> {
    return this.disposeScope();
  }
}

class HttpBackfillOperatorDriver implements BackfillOperatorDriver {
  readonly kind = 'http' as const;

  constructor(
    private readonly app: FastifyInstance,
    private readonly disposeScope: () => Promise<void>
  ) {}

  async status(): Promise<BackfillOperatorStatus> {
    const response = await this.app.inject({
      method: 'GET',
      url: '/internal/backfills',
      headers: { authorization: `Bearer ${defaultOperatorToken}` },
    });
    return Schema.decodeUnknownSync(HttpStatusSchema)(response.json());
  }

  async start(source: string): Promise<BackfillStartOutcome> {
    const response = await this.app.inject({
      method: 'POST',
      url: `/internal/backfills/${encodeURIComponent(source)}`,
      headers: { authorization: `Bearer ${defaultOperatorToken}` },
    });
    if (response.statusCode === 202) return 'Started';
    if (response.statusCode === 409) return 'AlreadyRunning';
    if (response.statusCode === 404) return 'UnknownSource';
    throw new Error(`Unexpected backfill start status ${response.statusCode}`);
  }

  async close(): Promise<void> {
    await this.app.close();
    await this.disposeScope();
  }
}

export async function createInProcessBackfillOperatorDriver(
  options: BackfillOperatorDriverOptions = {}
): Promise<BackfillOperatorDriver> {
  const { backfills, close } = await buildBackfillCapability(options);
  return new InProcessBackfillOperatorDriver(backfills, close);
}

export async function createHttpBackfillOperatorDriver(
  options: BackfillOperatorDriverOptions = {}
): Promise<BackfillOperatorDriver> {
  const { backfills, close } = await buildBackfillCapability(options);
  try {
    const app = await createTestHttpApp(
      { ...httpConfig, projectionVersion: 2, operatorToken: Redacted.make(defaultOperatorToken) },
      { backfills }
    );
    return new HttpBackfillOperatorDriver(app, close);
  } catch (error) {
    await close();
    throw error;
  }
}
