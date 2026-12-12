import type {
  GitHub,
  GitHubResult,
  GraphqlErrorDetail,
  IssueAndPullRequestLookups,
  IssueReadOptions,
} from '@wallpaperdb/github-sdk';
import type { GitHubSimulation, OperationName } from './contract.js';
import {
  incompleteReads,
  issueAndPullRequestNumbers,
  issueNumbers,
  missingIssueMessage,
  missingPullRequestMessage,
  pullRequestNumbers,
  queryCost,
  type Wanted,
  withProjectFields,
} from './reads.js';
import type { Answer, Reading } from './sdk-answers.js';

type BatchedReads = Pick<GitHub, 'readIssues' | 'readPullRequests' | 'readIssuesAndPullRequests'>;

/**
 * GitHub's error for an item the repository does not have. It names the field that asked for the
 * item and where the SDK's document selects it: the third line, or three lines further for each
 * item the read asks for before it.
 */
function missing(message: string, field: string, position: number): GraphqlErrorDetail {
  return {
    type: 'NOT_FOUND',
    message,
    path: ['repository', field],
    locations: [{ line: 3 + 3 * position, column: 5 }],
    extensions: null,
  };
}

/** The SDK reads an item a read of many does not find from the data, not from its error. */
function reportsMissingItem({ type, path }: GraphqlErrorDetail): boolean {
  return (
    type === 'NOT_FOUND' &&
    path?.length === 2 &&
    path[0] === 'repository' &&
    /^(issue|pullRequest)\d+$/.test(String(path[1]))
  );
}

export function batchedReads(simulation: GitHubSimulation, answer: Answer): BatchedReads {
  function found(
    wanted: Wanted,
    projectFields: readonly string[] | undefined
  ): Reading<IssueAndPullRequestLookups> {
    const issues = wanted.issues.map((number) => {
      const issue = simulation.issue(number);
      return { number, issue: issue && withProjectFields(issue, projectFields) };
    });
    const pullRequests = wanted.pullRequests.map((number) => ({
      number,
      pullRequest: simulation.pullRequest(number),
    }));
    const failure = incompleteReads([
      ...issues.map(({ issue }, index) => ({ issue, path: `repository.issue${index}` })),
      ...pullRequests.map(({ pullRequest }, index) => ({
        pullRequest,
        path: `repository.pullRequest${index}`,
      })),
    ]);
    const errors = [
      ...issues.flatMap(({ number, issue }, index) =>
        issue ? [] : [missing(missingIssueMessage(number), `issue${index}`, index)]
      ),
      ...pullRequests.flatMap(({ number, pullRequest }, index) =>
        pullRequest
          ? []
          : [
              missing(
                missingPullRequestMessage(number),
                `pullRequest${index}`,
                issues.length + index
              ),
            ]
      ),
    ];
    return {
      ...(failure ? { failure } : { value: { issues, pullRequests } }),
      errors,
      expects: reportsMissingItem,
    };
  }

  function read(
    operation: OperationName,
    wanted: Wanted,
    { projectFields, ...options }: IssueReadOptions
  ): Promise<GitHubResult<IssueAndPullRequestLookups>> {
    const cost = queryCost({
      issues: wanted.issues.length,
      pullRequests: wanted.pullRequests.length,
    });
    return answer(operation, options, () => found(wanted, projectFields), cost);
  }

  return {
    async readIssues(numbers, options = {}) {
      const wanted = { issues: issueNumbers(numbers), pullRequests: [] };
      const lookups = await read('readIssues', wanted, options);
      return lookups.ok ? { ...lookups, value: lookups.value.issues } : lookups;
    },

    async readPullRequests(numbers, options = {}) {
      const wanted = { issues: [], pullRequests: pullRequestNumbers(numbers) };
      const lookups = await read('readPullRequests', wanted, options);
      return lookups.ok ? { ...lookups, value: lookups.value.pullRequests } : lookups;
    },

    async readIssuesAndPullRequests(numbers, options = {}) {
      return read('readIssuesAndPullRequests', issueAndPullRequestNumbers(numbers), options);
    },
  };
}
