import type { Facts, IssueObservation } from './contract.js';

export function retainIssuePullRequests(issue: IssueObservation, previous?: IssueObservation) {
  return previous ? { ...issue, pullRequests: previous.pullRequests } : issue;
}

/** Preserve membership and links that a scoped collection did not observe. */
export function retainUnobservedFacts(incoming: Facts, previous?: Facts): Facts {
  if (!previous) return incoming;
  if (incoming.unobserved === 'pullRequests') {
    const issues = new Map(previous.issues.map((issue) => [issue.number, issue]));
    return {
      ...incoming,
      issues: incoming.issues.map((issue) =>
        retainIssuePullRequests(issue, issues.get(issue.number))
      ),
      pullRequests: previous.pullRequests,
      verifiedPrBases: previous.verifiedPrBases,
    };
  }
  if (incoming.unobserved === 'issues') {
    const pulls = new Map(previous.pullRequests.map((pr) => [pr.number, pr]));
    return {
      ...incoming,
      issues: previous.issues,
      pullRequests: incoming.pullRequests.map((pr) => {
        const before = pulls.get(pr.number);
        return before
          ? {
              ...pr,
              linkedIssues: before.linkedIssues,
              crossReferencedIssues: before.crossReferencedIssues,
            }
          : pr;
      }),
    };
  }
  return incoming;
}
