import { expect, it } from 'vitest';
import { scheduleSchema } from '../src/platform/index.js';
import { functionalDetailTests } from './helpers/tags.js';

const base = 'a'.repeat(40);
const controls = { revision: 4, concurrency: 2, allowance: 3, paused: false, admissions: [] };

it(
  'discards a retired cycle selection and treats its cycle as accepted',
  functionalDetailTests,
  () => {
    const decoded = scheduleSchema.parse({
      ...controls,
      recovering: [7],
      cycle: {
        requestId: 'pre-cutover',
        startedAt: 1,
        concurrency: 2,
        allowance: 3,
        selected: [{ issue: 5, reason: 'Join implicitly', includeCodeFromIssues: [3, 4] }],
        bases: [{ issue: 5, base }],
      },
    });
    expect(decoded).not.toHaveProperty('recovering');
    expect(decoded.cycle).toEqual({
      requestId: 'pre-cutover',
      startedAt: 1,
      concurrency: 2,
      allowance: 3,
      scope: '',
    });
  }
);

it(
  'discards the recorded scope of a cycle that selected work before the cutover',
  functionalDetailTests,
  () => {
    const decoded = scheduleSchema.parse({
      ...controls,
      cycle: {
        requestId: 'pre-cutover',
        startedAt: 1,
        concurrency: 2,
        allowance: 3,
        selected: [{ issue: 5, reason: 'Join implicitly', includeCodeFromIssues: [3] }],
        bases: [{ issue: 5, base }],
        scope: 'legacy-scope',
        modelAttemptId: 'attempt',
      },
    });
    expect(decoded.cycle).toEqual({
      requestId: 'pre-cutover',
      startedAt: 1,
      concurrency: 2,
      allowance: 3,
      scope: '',
      modelAttemptId: 'attempt',
    });
  }
);

it(
  'keeps the scope of an accepted cycle that recorded an empty selection',
  functionalDetailTests,
  () => {
    const decoded = scheduleSchema.parse({
      ...controls,
      cycle: {
        requestId: 'accepted',
        startedAt: 1,
        concurrency: 2,
        allowance: 3,
        selected: [],
        scope: 'requirements',
        modelAttemptId: 'attempt',
      },
    });
    expect(decoded.cycle).toEqual({
      requestId: 'accepted',
      startedAt: 1,
      concurrency: 2,
      allowance: 3,
      scope: 'requirements',
      modelAttemptId: 'attempt',
    });
  }
);

it('leaves an unaccepted planning cycle unaccepted', functionalDetailTests, () => {
  const cycle = { requestId: 'gathering', startedAt: 1, concurrency: 2, allowance: 3 };
  expect(scheduleSchema.parse({ ...controls, cycle }).cycle).toEqual(cycle);
});
