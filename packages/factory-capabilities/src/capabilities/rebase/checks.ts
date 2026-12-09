import type { CheckEvidence } from './contract.js';

// biome-ignore lint/plugin/noProseOutsideMessages: GitHub Actions check-run name matched against CI status, not user-facing text.
const buildLintAndTestCheck = 'Build, Lint, and Test';
const requiredChecks = [buildLintAndTestCheck, 'E2E Tests', 'Container E2E Tests'];

export function isCheckApplicable(name: string, ignored: readonly string[]) {
  return !ignored.includes(name);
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
      (name) => !isCheckApplicable(name, ignored) || checks.some((check) => check.name === name)
    )
  );
}

export function checkMustPass(name: string) {
  return requiredChecks.includes(name) || name.startsWith('codecov/');
}

/** Prior passing checks can qualify unchanged code while its current check set is incomplete. */
export function usableChecks(
  current: readonly CheckEvidence[],
  previous: readonly (readonly CheckEvidence[])[],
  ignored: readonly string[]
) {
  for (const checks of [current, ...previous]) {
    const applicable = checks.filter(({ name }) => isCheckApplicable(name, ignored));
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
