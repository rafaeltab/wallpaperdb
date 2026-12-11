import { z } from 'zod';
import type { GitHub, GitHubConfig } from './contract.js';
import {
  issueFragments,
  issueSchema,
  projectFieldDeclarations,
  projectFieldVariables,
} from './issue.js';
import type { Requests } from './requests.js';

type IssueOperations = Pick<GitHub, 'readIssue'>;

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
  };
}
