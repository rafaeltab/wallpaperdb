import type { PermissionReport } from '../plan/index.js';
import type { Coverage, Tables } from './model.js';
export function coverageFor(
  issues: Tables['issues'],
  providerAvailable: boolean,
  permissions?: PermissionReport
): Coverage {
  const unresolvedIssueIds = Object.values(issues)
    .filter((issue) => issue.metadata.state === 'unknown')
    .map((issue) => issue.id);
  const reasons: Coverage['reasons'][number][] = [];
  if (!providerAvailable)
    reasons.push({ code: 'initial', message: 'Provider facts have not been observed.' });
  if (unresolvedIssueIds.length && providerAvailable)
    reasons.push({
      code: 'missing-context',
      message: 'Some referenced issues have not been observed.',
    });
  const denied = new Set(
    permissions?.checks
      .filter((check) => check.state === 'missing')
      .map((check) => check.permission)
  );
  if (denied.has('issues-read') || denied.has('project-read'))
    reasons.push({ code: 'issues-unavailable', message: 'Issue data is unavailable.' });
  if (denied.has('pull-requests-read') || denied.has('project-read'))
    reasons.push({
      code: 'pull-requests-unavailable',
      message: 'Pull request data is unavailable.',
    });
  return {
    state: !providerAvailable ? 'unavailable' : reasons.length ? 'partial' : 'complete',
    reasons,
    unresolvedIssueIds,
  };
}
