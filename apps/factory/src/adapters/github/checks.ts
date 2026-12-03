import { z } from 'zod';
import type { CheckEvidence } from '../../capabilities/rebase/index.js';
const requiredChecks = ['Build, Lint, and Test', 'E2E Tests', 'Container E2E Tests'];
export function eligibleChecks<T extends { name: string } | { context: string }>(
  checks: readonly T[],
  ignored: readonly string[]
) {
  const names = new Set(ignored);
  return checks.filter((check) => !names.has('name' in check ? check.name : check.context));
}

/** The same current-head CI policy gates publication and prerequisite reuse. */
export function passingChecks(
  checks: readonly { name: string; success: boolean; skipped: boolean }[],
  ignored: readonly string[]
) {
  return (
    checks.some((check) => check.success) &&
    checks.every((check) => check.success || (check.skipped && !checkMustPass(check.name))) &&
    requiredChecks.every(
      (name) => ignored.includes(name) || checks.some((check) => check.name === name)
    )
  );
}

export function checkMustPass(name: string) {
  return requiredChecks.includes(name) || name.startsWith('codecov/');
}

export function normalizeChecks(
  checks: readonly (
    | { name: string; status: string; conclusion: string | null }
    | { context: string; state: string }
  )[]
) {
  return checks.map(normalizeCheck);
}

type Check = z.infer<typeof checkRollup>[number];
export function ciFailed(check: Check) {
  return 'name' in check
    ? check.status === 'COMPLETED' &&
        ['FAILURE', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(
          check.conclusion ?? ''
        )
    : ['FAILURE', 'ERROR'].includes(check.state);
}

function normalizeCheck(check: Check) {
  return 'name' in check
    ? {
        name: check.name,
        success: check.status === 'COMPLETED' && check.conclusion === 'SUCCESS',
        skipped:
          check.status === 'COMPLETED' &&
          (check.conclusion === 'SKIPPED' || check.conclusion === 'NEUTRAL'),
      }
    : { name: check.context, success: check.state === 'SUCCESS', skipped: false };
}

export const checkRollup = z.array(
  z.union([
    z.object({ name: z.string(), status: z.string(), conclusion: z.string().nullable() }),
    z.object({ context: z.string(), state: z.string() }),
  ])
);
export function rebaseChecks(checks: z.infer<typeof checkRollup>): readonly CheckEvidence[] {
  return checks.map((check) => {
    const normalized = normalizeCheck(check);
    return {
      name: normalized.name,
      state: normalized.success
        ? 'passed'
        : normalized.skipped
          ? 'skipped'
          : (
                'name' in check
                  ? check.status !== 'COMPLETED'
                  : check.state === 'PENDING' || check.state === 'EXPECTED'
              )
            ? 'pending'
            : 'failed',
    };
  });
}

/** Prior passing checks can qualify unchanged code while its current check set is incomplete. */
export function usableChecks(
  current: readonly CheckEvidence[],
  previous: readonly (readonly CheckEvidence[])[],
  ignored: readonly string[]
) {
  for (const checks of [current, ...previous]) {
    const applicable = eligibleChecks(checks, ignored);
    if (
      applicable.some(
        (check) =>
          check.state === 'failed' || (check.state === 'skipped' && checkMustPass(check.name))
      )
    )
      return false;
    if (
      passingChecks(
        applicable.map(({ name, state }) => ({
          name,
          success: state === 'passed',
          skipped: state === 'skipped',
        })),
        ignored
      )
    )
      return true;
  }
  return false;
}
