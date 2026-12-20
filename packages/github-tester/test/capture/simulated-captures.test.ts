import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  type Capture,
  type CapturedOperation,
  capturedCalls,
  captureGitHub,
  readCaptures,
} from '../../src/capture/index.js';
import { capturedPullRequests } from '../../src/capture/operations.js';
import {
  type GitHubDsl,
  type GitHubTester,
  httpDriver,
  runThroughEveryDriver,
  sdkDriver,
  startGitHubTester,
} from '../../src/index.js';
import { captureDifferences, shapeDifferences } from '../helpers/capture-differences.js';
import { holdWhatTheCaptureReads } from '../helpers/capture-repository.js';
import {
  captureRepository,
  operations,
  type RateLimitAnswer,
  replayed,
  stored,
} from '../helpers/replay.js';
import { drivenAdapterIntegrationTests } from '../helpers/tags.js';

const stackTheCaptureCreates = (tester: GitHubDsl) =>
  tester.createStack([capturedPullRequests.stackBottom, capturedPullRequests.stackSecond]);

const writtenBefore: Partial<Record<CapturedOperation, (tester: GitHubDsl) => void>> = {
  readPullRequestStacks: stackTheCaptureCreates,
  addPullRequestsToStack: stackTheCaptureCreates,
};

function resemble(tester: GitHubTester, owner: string, scopes: readonly string[]) {
  holdWhatTheCaptureReads(tester, owner);
  tester.setTokenScopes(scopes);
}

/** Captures the simulated GitHub the way the capture script captures the real one. */
async function captureSimulatedGitHub(): Promise<readonly Capture[]> {
  const { target, scopes } = await captureRepository();
  const tester = await startGitHubTester({ driver: httpDriver(), ...target });
  const directory = await mkdtemp(join(tmpdir(), 'simulated-github-captures-'));
  try {
    resemble(tester, target.owner, scopes);
    const { baseUrl = '', token = '' } = tester.http ?? {};
    await captureGitHub({ ...target, baseUrl, token, directory });
    return await readCaptures(directory);
  } finally {
    await rm(directory, { recursive: true });
    await tester.stop();
  }
}

describe('simulated captures', drivenAdapterIntegrationTests, () => {
  it.each(operations)(
    'the SDK sends, and the fake server answers, %s as captured from GitHub',
    async (operation) => {
      const simulated = (await captureSimulatedGitHub()).find(
        (capture) => capture.operation === operation
      );

      expect(simulated && captureDifferences(simulated, await stored(operation))).toEqual([]);
    }
  );

  it.each(operations)(
    'both drivers report %s the way the SDK reports GitHub',
    async (operation) => {
      const { target, scopes } = await captureRepository();
      const real = await replayed(operation);

      const simulated = await runThroughEveryDriver(async (tester) => {
        resemble(tester, target.owner, scopes);
        writtenBefore[operation]?.(tester);
        return capturedCalls[operation](tester.github);
      }, target);

      expect(shapeDifferences(simulated, real)).toEqual([]);
      expect(simulated).toMatchObject({
        quota: { resource: real.quota.resource, graphqlCost: real.quota.graphqlCost },
        scopes: real.scopes,
      });
    }
  );

  it('a new simulated GitHub grants each resource the quota GitHub grants', async () => {
    const limits = (resources: Readonly<Record<string, { readonly limit: number }>>) =>
      Object.fromEntries(
        Object.entries(resources).map(([resource, { limit }]) => [resource, limit])
      );
    const [{ response }] = (await stored('readRateLimit')).exchanges;
    const tester = await startGitHubTester({ driver: sdkDriver() });

    const rateLimit = await tester.github.readRateLimit();
    await tester.stop();

    expect(rateLimit.ok && limits(rateLimit.value.resources)).toEqual(
      limits((response.body as RateLimitAnswer).resources)
    );
  });
});
