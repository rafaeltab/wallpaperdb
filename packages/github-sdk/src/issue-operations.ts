import { z } from 'zod';
import type { GitHub, GitHubConfig, GraphqlErrorDetail } from './contract.js';
import {
  issueFragments,
  issueSchema,
  projectFieldDeclarations,
  projectFieldVariables,
} from './issue.js';
import type { Requests } from './requests.js';

type IssueOperations = Pick<GitHub, 'readIssue' | 'readIssues'>;

function issueNumber(number: number): number {
  if (Number.isSafeInteger(number) && number > 0) return number;
  throw new RangeError(`An issue number is a positive integer, not ${number}.`);
}

function readIssueDocument(projectFields: readonly string[]): string {
  return `query ReadIssue($owner: String!, $name: String!, $number: Int!${projectFieldDeclarations(projectFields)}) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      ...IssueFields
    }
  }
  rateLimit {
    cost
  }
}

${issueFragments(projectFields)}`;
}

const issueAlias = (index: number) => `issue${index}`;

function issueNumbers(numbers: readonly number[]): readonly number[] {
  if (numbers.length === 0) throw new RangeError('Reading issues needs at least one issue number.');
  return numbers.map(issueNumber);
}

function readIssuesDocument(count: number, projectFields: readonly string[]): string {
  const indexes = Array.from({ length: count }, (_, index) => index);
  const declarations = indexes.map((index) => `, $${issueAlias(index)}: Int!`).join('');
  const selections = indexes
    .map(
      (index) => `
    ${issueAlias(index)}: issue(number: $${issueAlias(index)}) {
      ...IssueFields
    }`
    )
    .join('');
  return `query ReadIssues($owner: String!, $name: String!${declarations}${projectFieldDeclarations(projectFields)}) {
  repository(owner: $owner, name: $name) {${selections}
  }
  rateLimit {
    cost
  }
}

${issueFragments(projectFields)}`;
}

/** GitHub answers `null` for an issue it does not have and names it in a `NOT_FOUND` error. */
function reportsMissingIssue({ type, path }: GraphqlErrorDetail): boolean {
  return (
    type === 'NOT_FOUND' &&
    path?.length === 2 &&
    path[0] === 'repository' &&
    /^issue\d+$/.test(String(path[1]))
  );
}

export function issueOperations(requests: Requests, config: GitHubConfig): IssueOperations {
  const repository = { owner: config.owner, name: config.repository };
  return {
    async readIssue(number, { projectFields = [], ...options } = {}) {
      return requests.graphql(
        readIssueDocument(projectFields),
        { ...repository, number: issueNumber(number), ...projectFieldVariables(projectFields) },
        z
          .object({ repository: z.object({ issue: issueSchema(projectFields) }) })
          .transform((data) => data.repository.issue),
        options
      );
    },

    async readIssues(numbers, { projectFields = [], ...options } = {}) {
      const wanted = issueNumbers(numbers);
      const issue = issueSchema(projectFields).nullable();
      const aliased = wanted.map((number, index) => [issueAlias(index), number] as const);
      return requests.graphql(
        readIssuesDocument(wanted.length, projectFields),
        { ...repository, ...Object.fromEntries(aliased), ...projectFieldVariables(projectFields) },
        z
          .object({
            repository: z.object(Object.fromEntries(aliased.map(([alias]) => [alias, issue]))),
          })
          .transform((data) =>
            aliased.map(([alias, number]) => ({ number, issue: data.repository[alias] }))
          ),
        options,
        reportsMissingIssue
      );
    },
  };
}
