import { AssertionError } from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import type { GitHubTester, GitHubTesterOptions, ProtocolDriver } from './contract.js';
import { httpDriver } from './http-driver/http-driver.js';
import { sdkDriver } from './sdk-driver/sdk-driver.js';
import { startGitHubTester } from './tester.js';

export interface DriverParityOptions extends Omit<GitHubTesterOptions, 'driver'> {
  /** Defaults to the HTTP driver with the real SDK and the SDK driver. */
  readonly drivers?: readonly ProtocolDriver[];
}

export class DriverParityError extends Error {
  constructor(reference: string, diverging: string, difference: string) {
    super(
      `The ${diverging} driver observed a different outcome than the ${reference} driver.\n${difference}`
    );
    this.name = 'DriverParityError';
  }
}

async function observe<Observation>(
  driver: ProtocolDriver,
  scenario: (tester: GitHubTester) => Promise<Observation>,
  options: Omit<GitHubTesterOptions, 'driver'>
): Promise<Observation> {
  const tester = await startGitHubTester({ ...options, driver });
  try {
    return await scenario(tester);
  } finally {
    await tester.stop();
  }
}

/**
 * Runs the scenario against a fresh simulated GitHub through every driver and requires each to
 * observe the same outcome. Resolves to that shared observation.
 */
export async function runThroughEveryDriver<Observation>(
  scenario: (tester: GitHubTester) => Promise<Observation>,
  { drivers = [httpDriver(), sdkDriver()], ...options }: DriverParityOptions = {}
): Promise<Observation> {
  const [reference, ...others] = drivers;
  if (!reference) throw new TypeError('Driver parity needs at least one driver.');
  const expected = await observe(reference, scenario, options);
  for (const driver of others) {
    const observed = await observe(driver, scenario, options);
    if (!isDeepStrictEqual(observed, expected)) {
      const difference = new AssertionError({
        actual: observed,
        expected,
        operator: 'deepStrictEqual',
      });
      throw new DriverParityError(reference.name, driver.name, difference.message);
    }
  }
  return expected;
}
