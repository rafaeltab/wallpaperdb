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
const day = 24 * 60 * 60 * 1_000_000_000;
beforeAll(async () => {
  await tester.setup();
  const manager = await (await tester.nats.getConnection()).jetstreamManager();
  await manager.streams.update('ASSET', { max_age: 7 * day });
});
afterAll(() => tester.destroy());

/** A service process whose warnings are kept. */
function service() {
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
  return { warnings, makeRuntime };
}
const outcome = (runtime: ReturnType<ReturnType<typeof service>['makeRuntime']>) =>
  runtime.runPromise(AnalysisConsumerHealth).then(
    () => undefined,
    (error: unknown) => error
  );

async function restartWithQuarantineAge(maxAge: number) {
  const { warnings, makeRuntime } = service();
  const manager = await (await tester.nats.getConnection()).jetstreamManager();
  const initial = makeRuntime();
  await initial.runPromise(AnalysisConsumerHealth);
  await initial.dispose();
  const original = (await manager.streams.info('COLOR_EXTRACTOR_QUARANTINE')).config.max_age;
  const { subjects } = (
    await manager.streams.update('COLOR_EXTRACTOR_QUARANTINE', { max_age: maxAge })
  ).config;
  const { seq } = await (await tester.nats.getConnection())
    .jetstream()
    .publish(subjects[0] ?? '', 'retained record');
  const restarted = makeRuntime();
  try {
    const failure = await outcome(restarted);
    const { config } = await manager.streams.info('COLOR_EXTRACTOR_QUARANTINE');
    const record = await manager.streams.getMessage('COLOR_EXTRACTOR_QUARANTINE', { seq });
    return { failure, warnings, maxAge: config.max_age, record: record.string() };
  } finally {
    await restarted.dispose();
    await manager.streams.update('COLOR_EXTRACTOR_QUARANTINE', { max_age: original });
  }
}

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
          'quarantine.expected_age_limit': '14d',
        },
      ],
    ]);
  }
);

it(
  'lowers the former limit of 30 days to 14 days without losing records',
  drivingAdapterIntegrationTests,
  async () => {
    expect(await restartWithQuarantineAge(30 * day)).toEqual({
      failure: undefined,
      warnings: [],
      maxAge: 14 * day,
      record: 'retained record',
    });
  }
);

it(
  'refuses to start when quarantine keeps messages shorter than expected, naming both limits',
  drivingAdapterIntegrationTests,
  async () => {
    const restart = await restartWithQuarantineAge(13 * day);
    expect(restart.failure).toMatchObject({
      _tag: 'ExtractionUnavailable',
      operation: 'configure-quarantine',
      cause: { message: expect.stringMatching(/at least 14d.*found 13d/) },
    });
    expect(restart.maxAge).toBe(13 * day);
    expect(restart.warnings).toEqual([]);
  }
);

it(
  'warns about a stream that keeps events longer than seven days and refuses a shorter one',
  drivingAdapterIntegrationTests,
  async () => {
    const name = 'ASSET';
    const manager = await (await tester.nats.getConnection()).jetstreamManager();
    const startWithAge = async (max_age: number) => {
      await manager.streams.update(name, { max_age });
      const { warnings, makeRuntime } = service();
      const runtime = makeRuntime();
      try {
        return { failure: await outcome(runtime), warnings };
      } finally {
        await runtime.dispose();
        await manager.streams.update(name, { max_age: 7 * day });
      }
    };
    expect(await startWithAge(0)).toEqual({
      failure: undefined,
      warnings: [
        [
          expect.stringContaining('longer than expected'),
          expect.objectContaining({ 'stream.name': name, 'stream.age_limit': 'unlimited' }),
        ],
      ],
    });
    expect(await startWithAge(6 * day)).toMatchObject({
      failure: {
        _tag: 'ExtractionUnavailable',
        operation: 'check-event-retention',
        cause: expect.stringMatching(/at least 7d.*found 6d/),
      },
      warnings: [],
    });
  }
);
