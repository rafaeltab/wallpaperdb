import { z } from 'zod';
import type {
  CiFailureEvidence,
  CiRepairComparisonEvidence,
} from '../../capabilities/plan/index.js';
import type { CheckEvidence, PublishedRebase } from '../../capabilities/rebase/index.js';
const requiredChecks = ['Build, Lint, and Test', 'E2E Tests', 'Container E2E Tests'];
export interface CiEvidence {
  readonly ignored: readonly string[];
  readonly failures: readonly CiFailureEvidence[];
  readonly managedRebases?: readonly PublishedRebase[];
  readonly repairComparisons?: readonly CiRepairComparisonEvidence[];
}

export function supersededCiComparison(
  ci: CiEvidence | undefined,
  pr: number,
  current: { url: string; headRefName: string; headRefOid: string; baseRefName?: string },
  startedAt: number | undefined
) {
  return (
    startedAt !== undefined &&
    (ci?.repairComparisons?.some(
      (comparison) =>
        comparison.pr === pr &&
        comparison.url === current.url &&
        comparison.branch === current.headRefName &&
        comparison.revision > startedAt &&
        (comparison.retired ||
          comparison.head !== current.headRefOid ||
          comparison.target !== current.baseRefName)
    ) ??
      false)
  );
}

export function hasNewerApplicableFailure(
  ci: CiEvidence,
  pr: number,
  head: string,
  receivedAt: number | undefined
) {
  return (
    receivedAt !== undefined &&
    ci.failures.some(
      (failure) =>
        failure.pr === pr &&
        failure.head === head &&
        (failure.recordedRevision ?? 0) > receivedAt &&
        failure.checks.some((name) => !ci.ignored.includes(name))
    )
  );
}

export function retainedApplicableChecks(ci: CiEvidence, pr: number, head: string) {
  return ci.failures.flatMap((failure) =>
    failure.pr === pr && failure.head === head
      ? failure.checks.filter((name) => !ci.ignored.includes(name))
      : []
  );
}

export function retainedChecksPassed(
  checks: readonly CheckEvidence[],
  retained: readonly string[]
) {
  return retained.every((name) =>
    checks.some((check) => check.name === name && check.state === 'passed')
  );
}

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
