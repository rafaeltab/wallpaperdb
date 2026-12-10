import type { IssueObservation } from '../observe/index.js';
import { type ProjectionContext, gh, repositoryId } from './context.js';
import { issueEligibility, relationshipEvidence, satisfaction } from './eligibility.js';
import type { Issue } from './contract/model.js';
import { entity, unknown } from './values.js';
import * as messages from './messages.js';

function projectIssue(context: ProjectionContext, issue: IssueObservation, id: Issue['id']): Issue {
  const { input, addUser, addLabel } = context;
  const fact = context.itemFact(`issue:${issue.number}`);
  const { updatedAt, labelDetails, assigneeDetails } = issue;
  return entity({
    id,
    repositoryId,
    number: issue.number,
    observation: input.observations.items?.[`issue:${issue.number}`],
    metadata:
      updatedAt && labelDetails && assigneeDetails
        ? fact({
            title: issue.title,
            url: issue.url,
            state: issue.open ? ('open' as const) : ('closed' as const),
            updatedAt,
            labelIds: labelDetails.map(addLabel),
            assigneeIds: assigneeDetails.map(addUser),
            commentCount: issue.commentCount,
          })
        : unknown(gh, messages.richGitHubMetadataNotObserved),
    project: issue.projectDetails
      ? fact(issue.projectDetails)
      : unknown(gh, messages.projectFieldEvidenceUnavailable),
    eligibility: issueEligibility(issue, input.state),
  });
}

export function populateIssues(context: ProjectionContext) {
  const { tables, ensureIssue, facts } = context;
  if (!facts) return;
  for (const i of facts.issues ?? []) {
    const id = ensureIssue(i.number);
    const observed = context.itemObservedAt(`issue:${i.number}`);
    tables.issues[id] = projectIssue(context, i, id);
    for (const parent of i.parents) {
      const parentId = ensureIssue(parent);
      const rid = `relationship:parent/${parent}/${i.number}` as const;
      tables.relationships[rid] = entity({
        id: rid,
        kind: 'parent',
        parentIssueId: parentId,
        childIssueId: id,
        evidence: relationshipEvidence(i.nativeParent === parent, i, observed),
      });
    }
    for (const blocker of i.blockers) {
      const blockerId = ensureIssue(blocker);
      const rid = `relationship:prerequisite/${blocker}/${i.number}` as const;
      tables.relationships[rid] = entity({
        id: rid,
        kind: 'prerequisite',
        prerequisiteIssueId: blockerId,
        dependantIssueId: id,
        evidence: relationshipEvidence(i.nativeBlockers?.includes(blocker) ?? false, i, observed),
        satisfaction: satisfaction(i, blocker, facts),
      });
    }
  }
}
