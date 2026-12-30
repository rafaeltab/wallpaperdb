import { it } from '@effect/vitest';
import { Effect, Layer, Logger } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect } from 'vitest';
import { OpenSearchGateway, tombstoneSweepLayer } from '../src/adapters/opensearch/index.js';
import { ProjectionUnavailable } from '../src/capabilities/projection/index.js';
import { profileTombstoneContract } from './dsl/contracts/profile-tombstone-contract.js';
import { gatewayDsl } from './dsl/index.js';
import { capabilityTests, drivenAdapterUnitTests } from './tags.js';

describe('Profile tombstones', capabilityTests, () => {
  profileTombstoneContract(gatewayDsl.catalogue.inProcessScoped());
});

describe('Tombstone sweep schedule', drivenAdapterUnitTests, () => {
  it.effect('sweeps at startup and every hour, logging failures and defects', () =>
    Effect.gen(function* () {
      let sweeps = 0;
      const logged: string[] = [];
      const gateway = {
        read: {} as OpenSearchGateway['read'],
        project: {
          record: () => Effect.die('unexpected record'),
          sweepTombstones: () =>
            Effect.suspend(() => {
              sweeps++;
              if (sweeps === 1)
                return Effect.fail(new ProjectionUnavailable({ cause: 'controlled outage' }));
              return sweeps === 2 ? Effect.die('controlled defect') : Effect.succeed(0);
            }),
        },
        check: () => Effect.succeed(true),
      } satisfies OpenSearchGateway;
      yield* Layer.build(
        tombstoneSweepLayer.pipe(
          Layer.provide(
            Layer.merge(
              Layer.succeed(OpenSearchGateway, gateway),
              Logger.layer([Logger.map(Logger.formatJson, (line) => void logged.push(line))])
            )
          )
        )
      );

      yield* TestClock.adjust(0);
      expect(sweeps).toBe(1);
      yield* TestClock.adjust('59 minutes');
      expect(sweeps).toBe(1);
      yield* TestClock.adjust('1 minute');
      expect(sweeps).toBe(2);
      yield* TestClock.adjust('1 hour');
      expect(sweeps).toBe(3);
      const failureLogs = logged.filter((line) => line.includes('Tombstone sweep failed'));
      expect(failureLogs).toHaveLength(2);
      expect(failureLogs[0]).toContain('controlled outage');
      expect(failureLogs[1]).toContain('controlled defect');
    })
  );
});
