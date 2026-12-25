import { Effect } from 'effect';
import { expect, it } from 'vitest';
import {
  BoardCommands,
  BoardStore,
  makeBoard,
  type BoardRecord,
} from '../src/capabilities/board/index.js';
import { Time } from '../src/capabilities/job/index.js';
import type { ScheduleSnapshot } from '../src/capabilities/observe/index.js';
import { controlledBoardStore } from './fixtures/board-store.js';
import { issueObservation, parkedSnapshot, pullObservation } from './fixtures/v2.js';
import { capabilityTests } from './helpers/tags.js';

const pull = pullObservation(100, { linkedIssues: [1], ci: 'SUCCESS', review: 'APPROVED' });
const parked = parkedSnapshot(pull, true);
const input: ScheduleSnapshot = {
  ...parked,
  threads: {
    state: 'current',
    stale: false,
    observedAt: 2000,
    facts: {
      environmentId: 'env-1',
      projectId: 'project-1',
      threads: [
        {
          threadId: 't1',
          title: 'Thread',
          status: 'waiting',
          createdAt: null,
          updatedAt: null,
          branch: null,
          worktree: null,
          pullRequests: [],
        },
      ],
    },
  },
  observations: {
    ...parked.observations,
    jobsObservedAt: 20_000,
    items: {
      'job:parked-owner': {
        generation: 1,
        sequence: 1,
        attemptedAt: 20_000,
        observedAt: 19_000,
        failedAt: 20_000,
        error: 'timeout',
      },
    },
    facts: {
      issues: [
        issueObservation(1, { parents: [2], blockers: [3] }),
        issueObservation(2),
        issueObservation(3),
      ],
      pullRequests: [pull],
      verifiedPrBases: [],
    },
  },
};

/** The only values that may change without a revision. */
const unshown = [
  /^snapshot\.(cursor|committedAt|meta\.activity\.observedAt)$/,
  /^snapshot\.entities\.sources\.source:factory\.(observedAt|version)$/,
  /^snapshot\.entities\.jobs\.[^.]+\.(version|observation\.(generation|sequence|attemptedAt|observedAt|failedAt))$/,
  /^details\.[^.]+\.observedAt$/,
];

type Node = Record<string, unknown>;
const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null;

function changed(value: unknown) {
  if (typeof value === 'string') return `${value}-changed`;
  if (typeof value === 'number') return value + 1;
  return typeof value === 'boolean' ? !value : 'changed';
}

/** Every value in the board that can be changed, and every object that could gain a field. */
function edits(node: Node, path: string[] = []): string[][] {
  return [
    ...(Array.isArray(node) ? [] : [[...path, 'addedLater']]),
    ...Object.entries(node).flatMap(([key, value]) =>
      isNode(value) ? edits(value, [...path, key]) : [[...path, key]]
    ),
  ];
}

function edited(record: BoardRecord, path: readonly string[]): BoardRecord {
  const copy = structuredClone(record);
  let node: unknown = copy;
  for (const key of path.slice(0, -1)) node = isNode(node) ? node[key] : undefined;
  const last = path[path.length - 1];
  if (!isNode(node)) throw new Error(`No object at ${path.join('.')}`);
  node[last] = changed(node[last]);
  return copy;
}

/** Publishes `input` over a stored board and returns what was saved, if anything. */
async function publishOver(stored?: BoardRecord) {
  const store = controlledBoardStore({ record: stored });
  let saved: BoardRecord | undefined;
  await Effect.runPromise(
    makeBoard({ scopeId: 'identity', epoch: 'epoch', initial: input }).pipe(
      Effect.provideService(BoardStore, {
        ...store,
        save: (record, expected) => {
          saved = record;
          return store.save(record, expected);
        },
      }),
      Effect.provideService(BoardCommands, {
        execute: () => Effect.succeed({ state: 'succeeded', result: null, reasons: [] }),
      }),
      Effect.provideService(Time, { now: () => Effect.succeed(20_000) })
    )
  );
  return saved;
}

it(
  'makes a revision for a difference anywhere on the board except the confirmation dates',
  capabilityTests,
  async () => {
    const saved = await publishOver();
    if (!saved) throw new Error('Expected a first revision');
    // Another input version makes the board compare its projections instead of its inputs.
    const board: BoardRecord = { ...structuredClone(saved), inputVersion: 'other' };
    expect(await publishOver(board)).toBeUndefined();

    const quiet: string[] = [];
    const paths = edits({ snapshot: board.snapshot, details: board.details }).slice(1);
    for (const path of paths)
      if (!(await publishOver(edited(board, path)))) quiet.push(path.join('.'));

    expect(paths.length).toBeGreaterThan(300);
    expect(quiet.filter((path) => !unshown.some((allowed) => allowed.test(path)))).toEqual([]);
    for (const allowed of unshown) expect(quiet.some((path) => allowed.test(path))).toBe(true);
  }
);
