import type { GitHub, GitHubFailure, GraphqlErrorDetail, Issue } from '@wallpaperdb/github-sdk';
import type { GitHubSimulation } from './contract.js';
import {
  incompleteReads,
  issueNumber,
  missingIssueMessage,
  pageBounds,
  queryCost,
  reportsMissing,
  withProjectFields,
} from './reads.js';
import { restBlockedBy } from './rest-issues.js';
import { type Answer, answerPages, type Reading } from './sdk-answers.js';

type IssueOperations = Pick<GitHub, 'readIssue' | 'listIssues' | 'readIssueBlockedBy'>;

/** What the SDK reports when the REST API has nothing at the address. */
const notFound: GitHubFailure = { kind: 'not-found', status: 404, message: 'Not Found' };

/** GitHub's error for an issue the repository does not have, as the SDK's document asks for it. */
function missingIssue(number: number): GraphqlErrorDetail {
  return {
    type: 'NOT_FOUND',
    message: missingIssueMessage(number),
    path: ['repository', 'issue'],
    locations: [{ line: 3, column: 5 }],
    extensions: null,
  };
}

/** The SDK's issue operations, answered from the model as the SDK reports GitHub's answers. */
export function issueOperations(simulation: GitHubSimulation, answer: Answer): IssueOperations {
  return {
    async readIssue(number, { projectFields, ...options } = {}) {
      const wanted = issueNumber(number);
      return answer('readIssue', options, (): Reading<Issue> => {
        const expects = reportsMissing('repository', 'issue');
        const issue = simulation.issue(wanted);
        if (!issue) {
          const message = `The repository has no issue ${wanted}.`;
          const failure: GitHubFailure = { kind: 'not-found', status: 200, message };
          return { failure, errors: [missingIssue(wanted)], expects };
        }
        const failure = incompleteReads([{ issue, path: 'repository.issue' }]);
        return failure
          ? { failure, expects }
          : { value: withProjectFields(issue, projectFields), expects };
      });
    },

    async listIssues({ states, limit, pageSize, projectFields, ...options } = {}) {
      const listed = await answerPages(
        answer,
        'listIssues',
        options,
        pageBounds(pageSize, limit),
        (start, size) => {
          const matching = simulation
            .issues()
            .filter(({ state }) => states?.includes(state) ?? true);
          const entries = matching
            .slice(start, start + size)
            .map((issue) => withProjectFields(issue, projectFields));
          const failure = incompleteReads(
            entries.map((issue, index) => ({ issue, path: `repository.issues.nodes.${index}` }))
          );
          return failure ? { failure } : { value: { entries, total: matching.length } };
        },
        (size) => queryCost({ issues: size, lists: 1 })
      );
      if (!listed.ok) return listed;
      return { ...listed, value: { issues: listed.value.entries, totalCount: listed.value.total } };
    },

    async readIssueBlockedBy(number, { pageSize, ...options } = {}) {
      const wanted = issueNumber(number);
      const listed = await answerPages(
        answer,
        'readIssueBlockedBy',
        options,
        pageBounds(pageSize),
        (start, size) => {
          const blockers = restBlockedBy(simulation, wanted);
          if (!blockers) return { failure: notFound };
          return {
            value: { entries: blockers.slice(start, start + size), total: blockers.length },
          };
        },
        () => undefined
      );
      return listed.ok ? { ...listed, value: listed.value.entries } : listed;
    },
  };
}
