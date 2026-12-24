import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  NatsTesterBuilder,
} from '@wallpaperdb/test-utils';
import { Effect, Layer, Logger, ManagedRuntime } from 'effect';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  AnalysisConsumerHealth,
  natsAnalysisConsumerLayer,
  natsEventsLayer,
} from '../src/adapters/events/index.js';
import { AnalyzeSource } from '../src/capabilities/analysis/index.js';
import { drivingAdapterIntegrationTests } from './helpers/tags.js';

const Tester = createDefaultTesterBuilder()
  .with(DockerTesterBuilder)
  .with(NatsTesterBuilder)
  .build();
const tester = new Tester().withNats((n) => n.withJetstream()).withStream('ASSET');
beforeAll(() => tester.setup());
afterAll(() => tester.destroy());

async function restartWithQuarantineAge(maxAge: number) {
  const options = {
    url: tester.nats.config.endpoints.fromHost,
    stream: 'ASSET',
    serviceName: 'quarantine-age-contract',
  };
  const warnings: unknown[] = [];
  const captureWarnings = Logger.layer([
    Logger.make(({ logLevel, message }) => {
      if (logLevel === 'Warn') warnings.push(message);
    }),
  ]);
  const makeRuntime = () =>
    ManagedRuntime.make(
      natsAnalysisConsumerLayer(options).pipe(
        Layer.provide(natsEventsLayer(options)),
        Layer.provide(Layer.succeed(AnalyzeSource, { analyze: () => Effect.die('no input') })),
        Layer.provide(captureWarnings)
      )
    );
  const manager = await (await tester.nats.getConnection()).jetstreamManager();
  const initial = makeRuntime();
  await initial.runPromise(AnalysisConsumerHealth);
  await initial.dispose();
  const original = (await manager.streams.info('COLOR_EXTRACTOR_QUARANTINE')).config.max_age;
  await manager.streams.update('COLOR_EXTRACTOR_QUARANTINE', { max_age: maxAge });
  const restarted = makeRuntime();
  try {
    const failure = await restarted.runPromise(AnalysisConsumerHealth).then(
      () => undefined,
      (error: unknown) => error
    );
    const { config } = await manager.streams.info('COLOR_EXTRACTOR_QUARANTINE');
    return { failure, warnings, maxAge: config.max_age };
  } finally {
    await restarted.dispose();
    await manager.streams.update('COLOR_EXTRACTOR_QUARANTINE', { max_age: original });
  }
}
const day = 24 * 60 * 60 * 1_000_000_000;

it.each([
  { maxAge: 60 * day, actual: '60d' },
  { maxAge: 0, actual: 'Infinity' },
])(
  'starts with a warning when quarantine keeps messages for $actual, longer than expected',
  drivingAdapterIntegrationTests,
  async ({ maxAge, actual }) => {
    const restart = await restartWithQuarantineAge(maxAge);
    expect(restart.failure).toBeUndefined();
    expect(restart.maxAge).toBe(maxAge);
    expect(restart.warnings).toEqual([
      [
        expect.stringContaining('longer than expected'),
        {
          'quarantine.stream': 'COLOR_EXTRACTOR_QUARANTINE',
          'quarantine.age_limit': actual,
          'quarantine.expected_age_limit': '30d',
        },
      ],
    ]);
  }
);

it(
  'refuses to start when quarantine keeps messages shorter than expected, naming both limits',
  drivingAdapterIntegrationTests,
  async () => {
    const restart = await restartWithQuarantineAge(29 * day);
    expect(restart.failure).toMatchObject({
      _tag: 'ExtractionUnavailable',
      operation: 'configure-quarantine',
      cause: { message: expect.stringMatching(/at least 30d.*found 29d/) },
    });
    expect(restart.maxAge).toBe(29 * day);
    expect(restart.warnings).toEqual([]);
  }
);
