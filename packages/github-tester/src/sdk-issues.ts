import type { GitHub, GitHubFailure, Issue, IssueLookup } from '@wallpaperdb/github-sdk';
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

/** Where the SDK's `ReadIssue` document selects the issue, which GitHub names in its error. */
const readIssueLocation = { line: 3, column: 5 };

function missingIssue(number: number): GitHubFailure {
  return {
    kind: 'graphql-errors',
    errors: [
      {
        type: 'NOT_FOUND',
        message: missingIssueMessage(number),
        path: ['repository', 'issue'],
        locations: [readIssueLocation],
        extensions: null,
      },
    ],
  };
}

/** The SDK's issue operations, answered from the model as the SDK reports GitHub's answers. */
export function issueOperations(simulation: GitHubSimulation, answer: Answer): IssueOperations {
  return {
    async readIssue(number, options = {}) {
      const wanted = issueNumber(number);
      return answer('readIssue', options, (): Reading<Issue> => {
        const issue = simulation.issue(wanted);
        if (!issue) return { failure: missingIssue(wanted) };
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
        return failure ? { failure } : { value: found };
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
