import type { Facts } from '../observe/index.js';
import type { PermissionReport } from '../plan/index.js';
import type { Coverage, Tables } from './model.js';
export function coverageFor(
  issues: Tables['issues'],
  facts?: Facts,
  permissions?: PermissionReport
): Coverage {
  const providerAvailable = facts !== undefined;
  const unresolvedIssueIds = Object.values(issues)
    .filter((issue) => issue.metadata.state === 'unknown')
    .map((issue) => issue.id);
  const reasons: Coverage['reasons'][number][] = [];
  if (!providerAvailable)
    reasons.push({ code: 'initial', message: 'Provider facts have not been observed.' });
  else if (unresolvedIssueIds.length)
    reasons.push({
      code: 'missing-context',
      message: 'Some referenced issues have not been observed.',
    });
  reasons.push(...unavailableDataReasons(facts?.unobserved, permissions));
  return {
    state: !providerAvailable ? 'unavailable' : reasons.length ? 'partial' : 'complete',
    reasons,
    unresolvedIssueIds,
  };
}

function unavailableDataReasons(
  unobserved: Facts['unobserved'],
  permissions?: PermissionReport
): Coverage['reasons'][number][] {
  const denied = new Set(
    permissions?.checks
      .filter((check) => check.state === 'missing')
      .map((check) => check.permission)
  );
  const projectReadDenied = denied.has('project-read');
  const reasons: Coverage['reasons'][number][] = [];
  if (unobserved === 'issues' || denied.has('issues-read') || projectReadDenied)
    reasons.push({ code: 'issues-unavailable', message: 'Issue data is unavailable.' });
  if (unobserved === 'pullRequests' || denied.has('pull-requests-read') || projectReadDenied)
    reasons.push({
      code: 'pull-requests-unavailable',
      message: 'Pull request data is unavailable.',
    });
  return reasons;
}
