import { expect, it } from 'vitest';
import { DriverParityError, httpDriver, runThroughEveryDriver, sdkDriver } from '../src/index.js';
import { drivenAdapterIntegrationTests, drivenAdapterUnitTests } from './helpers/tags.js';

it(
  'rejects a scenario the drivers observe differently',
  drivenAdapterIntegrationTests,
  async () => {
    const run = runThroughEveryDriver(async (tester) => ({ driver: tester.driver }));

    await expect(run).rejects.toThrow(DriverParityError);
    await expect(run).rejects.toThrow(
      'The sdk driver observed a different outcome than the http driver.'
    );
    await expect(run).rejects.toThrow(/driver: 'sdk'[\s\S]*driver: 'http'/);
  }
);

it('gives each driver a fresh simulated GitHub', drivenAdapterIntegrationTests, async () => {
  const drivers: string[] = [];

  const requests = await runThroughEveryDriver(async (tester) => {
    drivers.push(tester.driver);
    await tester.github.readRepository();
    return tester.requests().length;
  });

  expect(drivers).toEqual(['http', 'sdk']);
  expect(requests).toBe(1);
});

it('runs only the drivers the test selects', drivenAdapterIntegrationTests, async () => {
  const order = await runThroughEveryDriver(async (tester) => tester.driver, {
    drivers: [httpDriver()],
  });

  expect(order).toBe('http');
});

it('reports a scenario failure as it happened', drivenAdapterUnitTests, async () => {
  const run = runThroughEveryDriver(
    async () => {
      throw new Error('the scenario broke');
    },
    { drivers: [sdkDriver()] }
  );

  await expect(run).rejects.toThrow('the scenario broke');
});

it('needs at least one driver', drivenAdapterUnitTests, async () => {
  const run = runThroughEveryDriver(async (tester) => tester.driver, { drivers: [] });

  await expect(run).rejects.toThrow(new TypeError('Driver parity needs at least one driver.'));
});
