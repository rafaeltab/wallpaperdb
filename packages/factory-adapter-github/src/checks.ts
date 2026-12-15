import type { SelectedPullRequest } from '@wallpaperdb/github-sdk';
import type {
  CiFailureEvidence,
  CiRepairComparisonEvidence,
} from '@wallpaperdb/factory-capabilities/plan';
import {
  isCheckApplicable,
  type CheckEvidence,
  type PublishedRebase,
} from '@wallpaperdb/factory-capabilities/rebase';
export interface CiEvidence {
  readonly ignored: readonly string[];
  readonly failures: readonly CiFailureEvidence[];
  readonly managedRebases?: readonly PublishedRebase[];
  readonly repairComparisons?: readonly CiRepairComparisonEvidence[];
}

interface CurrentPullComparison {
  url: string;
  headRefName: string;
  headRefOid: string;
  baseRefName?: string;
}

export function supersededCiComparison(
  ci: CiEvidence | undefined,
  pr: number,
  current: CurrentPullComparison,
  startedAt: number | undefined
) {
  if (startedAt === undefined) return false;
  return (
    ci?.repairComparisons?.some(
      (comparison) =>
        samePullIdentity(comparison, pr, current) &&
        comparison.revision > startedAt &&
        comparisonChanged(comparison, current)
    ) ?? false
  );
}

function samePullIdentity(
  comparison: CiRepairComparisonEvidence,
  pr: number,
  current: CurrentPullComparison
) {
  return (
    comparison.pr === pr &&
    comparison.url === current.url &&
    comparison.branch === current.headRefName
  );
}

function comparisonChanged(comparison: CiRepairComparisonEvidence, current: CurrentPullComparison) {
  return (
    comparison.retired ||
    comparison.head !== current.headRefOid ||
    comparison.target !== current.baseRefName
  );
}

export function hasNewerApplicableFailure(
  ci: CiEvidence,
  pr: number,
  head: string,
  startedAt: number | undefined
) {
  return (
    startedAt !== undefined &&
    ci.failures.some(
      (failure) =>
        failure.pr === pr &&
        failure.head === head &&
        (failure.recordedRevision ?? 0) > startedAt &&
        failure.checks.some((name) => isCheckApplicable(name, ci.ignored))
    )
  );
}

export function retainedApplicableChecks(ci: CiEvidence, pr: number, head: string) {
  return ci.failures.flatMap((failure) =>
    failure.pr === pr && failure.head === head
      ? failure.checks.filter((name) => isCheckApplicable(name, ci.ignored))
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
  return checks.filter((check) =>
    isCheckApplicable('name' in check ? check.name : check.context, ignored)
  );
}

export function normalizeChecks(checks: readonly Check[]) {
  return checks.map(normalizeCheck);
}

type Check =
  | { name: string; status: string; conclusion: string | null }
  | { context: string; state: string };

export const headChecks = ({ statusCheckRollup }: Pick<SelectedPullRequest, 'statusCheckRollup'>) =>
  statusCheckRollup?.contexts ?? [];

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

export function rebaseChecks(checks: readonly Check[]): readonly CheckEvidence[] {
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
