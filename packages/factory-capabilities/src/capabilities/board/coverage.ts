import type { Facts } from '../observe/index.js';
import type { PermissionReport } from '../plan/index.js';
import type { Coverage, Tables } from './contract/model.js';
import * as messages from './messages.js';
export function coverageFor(
  issues: Tables['issues'],
  facts?: Facts,
  permissions?: PermissionReport
): Coverage {
  const providerAvailable = facts !== undefined;
  const historical = historicalReferences(facts);
  const unresolvedIssueIds = Object.values(issues)
    .filter((issue) => issue.metadata.state === 'unknown' && !historical.has(issue.number))
    .map((issue) => issue.id);
  const reasons: Coverage['reasons'][number][] = [];
  if (!providerAvailable)
    reasons.push({ code: 'initial', message: messages.providerFactsNotObserved });
  else if (unresolvedIssueIds.length)
    reasons.push({
      code: 'missing-context',
      message: messages.referencedIssuesNotObserved,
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
    reasons.push({ code: 'issues-unavailable', message: messages.issueDataUnavailable });
  if (unobserved === 'pullRequests' || denied.has('pull-requests-read') || projectReadDenied)
    reasons.push({
      code: 'pull-requests-unavailable',
      message: messages.pullRequestDataUnavailable,
    });
  return reasons;
}

/**
 * Issues named only by merged or closed pull requests. The collector resolves issues
 * for open work alone, so their absence is a choice and hides nothing current.
 */
function historicalReferences(facts?: Facts) {
  const references = (open: boolean) =>
    (facts?.pullRequests ?? [])
      .filter((pull) => (pull.state === 'OPEN') === open)
      .flatMap((pull) => [...pull.linkedIssues, ...pull.crossReferencedIssues]);
  const current = new Set([
    ...references(true),
    ...(facts?.issues ?? []).flatMap((issue) => [...issue.blockers, ...issue.parents]),
  ]);
  return new Set(references(false).filter((issue) => !current.has(issue)));
}
