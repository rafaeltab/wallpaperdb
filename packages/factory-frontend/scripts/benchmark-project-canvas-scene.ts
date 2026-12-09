import { isDeepStrictEqual } from 'node:util';
import { fakeV2Server, type FactoryV2Snapshot } from '@wallpaperdb/factory-http-contract';
import { canvasLayout } from '../src/canvas/geometry';
import { createProjectCanvasScene } from '../src/canvas/project-canvas-scene';
import { createCanvasProjection } from '../src/canvas/view-model';
import { scenarioBoard } from '../test/fixtures/canvas/board';
import { buildScaleFixture } from '../test/fixtures/canvas/factory-scale-fixture';

const scenarioKinds = ['initial', 'status-only', 'geometry-change'] as const;
type ScenarioKind = (typeof scenarioKinds)[number];
type LayoutOptions = Parameters<typeof canvasLayout>[1];
type Layout = ReturnType<typeof canvasLayout>;
type BenchmarkSide = 'current' | 'baseline';

function summarize(times: number[]) {
  times.sort((a, b) => a - b);
  return {
    medianMs: times[Math.floor(times.length / 2)],
    p95Ms: times[Math.min(times.length - 1, Math.ceil(times.length * 0.95) - 1)],
  };
}

/** Measures actual public scene updates; assertions run outside the timed section. */
export async function benchmarkProjectCanvasScene(rounds: number) {
  const app = fakeV2Server({ epoch: 'scene-benchmark' });
  const seed = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
  await app.close();
  for (const count of [100, 200, 300] as const) {
    benchmarkScale(seed, count, rounds);
  }
}

function benchmarkScale(
  seed: FactoryV2Snapshot,
  count: Parameters<typeof buildScaleFixture>[0],
  rounds: number
) {
  const board = scenarioBoard(seed, buildScaleFixture(count));
  const options = { titleMode: 'ellipsis' as const, expandedNames: new Set<string>() };
  for (const kind of scenarioKinds) {
    benchmarkScenario(board, options, count, kind, rounds);
  }
}

function benchmarkScenario(
  board: FactoryV2Snapshot,
  options: LayoutOptions,
  count: number,
  kind: ScenarioKind,
  rounds: number
) {
  const scene = createProjectCanvasScene();
  const project = createCanvasProjection();
  scene(board, options);
  canvasLayout(project(board), options);
  const measurements: Record<BenchmarkSide, number[]> = { current: [], baseline: [] };
  for (let round = 0; round < rounds; round++) {
    const next = changedBoard(board, round);
    const display = displayOptions(options, kind, round);
    const candidates = {
      current: () =>
        (kind === 'initial' ? createProjectCanvasScene() : scene)(next, display).layout,
      baseline: () =>
        canvasLayout((kind === 'initial' ? createCanvasProjection() : project)(next), display),
    };
    const { current, baseline } = measureRound(candidates, measurements, round);
    if (!isDeepStrictEqual(current, baseline))
      throw new Error(`Project canvas scene changed for ${count}/${kind}`);
  }
  console.log(
    JSON.stringify({
      scenario: `scene-${count}-${kind}`,
      rounds,
      measurements: {
        current: summarize(measurements.current),
        baseline: summarize(measurements.baseline),
      },
    })
  );
}

function changedBoard(board: FactoryV2Snapshot, round: number) {
  const item = Object.values(board.entities.items)[0];
  return {
    ...board,
    entities: {
      ...board.entities,
      items: {
        ...board.entities.items,
        [item.id]: {
          ...item,
          version: String(round + 2),
          status: { ...item.status, label: `Status ${round}`, active: !!(round % 2) },
        },
      },
    },
  };
}

function displayOptions(options: LayoutOptions, kind: ScenarioKind, round: number) {
  return kind === 'geometry-change'
    ? { ...options, collapsed: new Set(round % 2 ? [] : ['planned-none']) }
    : options;
}

function measureRound(
  candidates: Record<BenchmarkSide, () => Layout>,
  measurements: Record<BenchmarkSide, number[]>,
  round: number
) {
  const layouts: Partial<Record<BenchmarkSide, Layout>> = {};
  const labels =
    round % 2 ? (['baseline', 'current'] as const) : (['current', 'baseline'] as const);
  for (const label of labels) {
    const start = performance.now();
    const value = candidates[label]();
    measurements[label].push(performance.now() - start);
    layouts[label] = value;
  }
  return layouts;
}
