import type {
  GitHub,
  GitHubFailure,
  GraphqlErrorDetail,
  Issue,
  IssueLookup,
} from '@wallpaperdb/github-sdk';
import type { GitHubSimulation } from './contract.js';
import {
  incompleteRead,
  incompleteReads,
  issueNumber,
  issueNumbers,
  issueQueryCost,
  missingIssueMessage,
  pageBounds,
} from './issue-reads.js';
import { restBlockedBy } from './rest-issues.js';
import { type Answer, answerPages, type Reading } from './sdk-answers.js';

type IssueOperations = Pick<
  GitHub,
  'readIssue' | 'readIssues' | 'listIssues' | 'readIssueBlockedBy'
>;

/** What the SDK reports when the REST API has nothing at the address. */
const notFound: GitHubFailure = { kind: 'not-found', status: 404, message: 'Not Found' };

/**
 * GitHub's error for an issue the repository does not have. It names the field that asked for the
 * issue and where the SDK's document selects it: the third line, or three lines further for each
 * issue a read of many asks for before it.
 */
function missingIssue(number: number, field = 'issue', index = 0): GraphqlErrorDetail {
  return {
    type: 'NOT_FOUND',
    message: missingIssueMessage(number),
    path: ['repository', field],
    locations: [{ line: 3 + 3 * index, column: 5 }],
    extensions: null,
  };
}

/** The SDK reads an issue a read of many does not find from the data, not from its error. */
function reportsMissingIssue({ type, path }: GraphqlErrorDetail): boolean {
  return (
    type === 'NOT_FOUND' &&
    path?.length === 2 &&
    path[0] === 'repository' &&
    /^issue\d+$/.test(String(path[1]))
  );
}

/** The SDK's issue operations, answered from the model as the SDK reports GitHub's answers. */
export function issueOperations(simulation: GitHubSimulation, answer: Answer): IssueOperations {
  return {
    async readIssue(number, options = {}) {
      const wanted = issueNumber(number);
      return answer('readIssue', options, (): Reading<Issue> => {
        const issue = simulation.issue(wanted);
        if (!issue) {
          return { failure: { kind: 'graphql-errors', errors: [missingIssue(wanted)] } };
        }
        const failure = incompleteRead(issue, 'repository.issue');
        return failure ? { failure } : { value: issue };
      });
    },

    async readIssues(numbers, options = {}) {
      const wanted = issueNumbers(numbers);
      const read = (): Reading<readonly IssueLookup[]> => {
        const found = wanted.map((number) => ({ number, issue: simulation.issue(number) }));
        const failure = incompleteReads(
          found.map(({ issue }, index) => ({ issue, path: `repository.issue${index}` }))
        );
        const errors = found.flatMap(({ number, issue }, index) =>
          issue ? [] : [missingIssue(number, `issue${index}`, index)]
        );
        return {
          ...(failure ? { failure } : { value: found }),
          errors,
          expects: reportsMissingIssue,
        };
      };
      return answer('readIssues', options, read, issueQueryCost(wanted.length));
    },

    async listIssues({ states, limit, pageSize, ...options } = {}) {
      const listed = await answerPages(
        answer,
        'listIssues',
        options,
        pageBounds(pageSize, limit),
        (start, size) => {
          const matching = simulation
            .issues()
            .filter(({ state }) => states?.includes(state) ?? true);
          const entries = matching.slice(start, start + size);
          const failure = incompleteReads(
            entries.map((issue, index) => ({ issue, path: `repository.issues.nodes.${index}` }))
          );
          return failure ? { failure } : { value: { entries, total: matching.length } };
        },
        (size) => issueQueryCost(size, 1)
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
