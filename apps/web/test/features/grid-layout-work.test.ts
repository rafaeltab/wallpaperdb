import { Worker } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import { capabilityTests } from '../helpers/tags';

const packer = new URL('../../src/features/grid-layout/packing.ts', import.meta.url).href;

// A worker has its own V8 counters, so counting here does not disturb Vitest's coverage.
const countSteps = `
  const { Session } = require('node:inspector/promises');
  const { parentPort, workerData } = require('node:worker_threads');
  (async () => {
    const session = new Session();
    session.connect();
    await session.post('Profiler.enable');
    await session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
    const { binPackLayout } = await import(workerData.packer);
    binPackLayout(workerData.items, workerData.gridWidth);
    const { result } = await session.post('Profiler.takePreciseCoverage');
    const blocks = result
      .filter(({ url }) => url === workerData.packer)
      .flatMap(({ functions }) => functions.flatMap(({ ranges }) => ranges));
    parentPort.postMessage(blocks.reduce((steps, { count }) => steps + count, 0));
  })();
`;

/** How many times V8 entered any block of the packer while placing this many cards. */
function packingSteps(cardCount: number) {
  const ratios = [1.78, 1.6, 1.33, 2.37, 0.5625, 1, 2.39, 1.5, 0.46];
  const items = Array.from({ length: cardCount }, (_, index) => {
    const ratio = ratios[(index * 7 + (index >> 3) * 5) % ratios.length];
    const width = 475 * (ratio >= 2 ? 2 : 1);
    return { id: `${index}`, width, height: width / ratio };
  });
  return new Promise<number>((resolve, reject) => {
    const worker = new Worker(countSteps, {
      eval: true,
      execArgv: [],
      workerData: { packer, items, gridWidth: 1441 },
    });
    worker.once('message', resolve);
    worker.once('error', reject);
  });
}

describe('grid packing work', capabilityTests, () => {
  it('stays far below comparing every pair of free rectangles for each of 2,000 cards', async () => {
    const steps = await packingSteps(2000);

    // About 4,600 steps per card; comparing every pair takes about 137,000.
    expect(steps / 2000).toBeGreaterThan(100);
    expect(steps / 2000).toBeLessThan(15_000);
  });
});
