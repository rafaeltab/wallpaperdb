import { z } from 'zod';
import type { GitHub, GitHubConfig } from '../contract.js';
import { foundOr, reportsMissing } from '../failures/missing-objects.js';
import { issueNumber } from '../objects/numbers.js';
import { fragmentDefinitions } from '../objects/related-objects.js';
import { connectionPage } from '../transport/connections.js';
import { pageBounds, readPages } from '../transport/pagination.js';
import type { Requests } from '../transport/requests.js';
import {
  issueFragments,
  issueSchema,
  projectFieldDeclarations,
  projectFieldVariables,
} from './issue.js';
import { restIssuePage } from './issue-dependencies.js';

type IssueOperations = Pick<GitHub, 'readIssue' | 'listIssues' | 'readIssueBlockedBy'>;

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

${fragmentDefinitions(issueFragments(projectFields))}`;
}

function listIssuesDocument(projectFields: readonly string[]): string {
  return `query ListIssues($owner: String!, $name: String!, $first: Int!, $after: String, $states: [IssueState!]${projectFieldDeclarations(projectFields)}) {
  repository(owner: $owner, name: $name) {
    issues(first: $first, after: $after, states: $states, orderBy: { field: CREATED_AT, direction: ASC }) {
      totalCount
      nodes {
        ...IssueFields
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
  rateLimit {
    cost
  }
}

${fragmentDefinitions(issueFragments(projectFields))}`;
}

function issuePageSchema(projectFields: readonly string[]) {
  return z
    .object({ repository: z.object({ issues: connectionPage(issueSchema(projectFields)) }) })
    .transform((data) => data.repository.issues);
}

export function issueOperations(requests: Requests, config: GitHubConfig): IssueOperations {
  const repository = { owner: config.owner, name: config.repository };
  const repositoryPath = `repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repository)}`;
  return {
    async readIssue(number, { projectFields = [], ...options } = {}) {
      const wanted = issueNumber(number);
      const read = await requests.graphql(
        readIssueDocument(projectFields),
        { ...repository, number: wanted, ...projectFieldVariables(projectFields) },
        z
          .object({ repository: z.object({ issue: issueSchema(projectFields).nullable() }) })
          .transform((data) => data.repository.issue),
        options,
        reportsMissing('repository', 'issue')
      );
      return foundOr(read, `The repository has no issue ${wanted}.`);
    },

    async listIssues({ projectFields = [], states, limit, pageSize, ...options } = {}) {
      const document = listIssuesDocument(projectFields);
      const page = issuePageSchema(projectFields);
      const filter = { states: states ?? null, ...projectFieldVariables(projectFields) };
      const read = await readPages(
        null,
        pageBounds(pageSize, limit),
        options,
        (after: string | null, first, call) =>
          requests.graphql(document, { ...repository, first, after, ...filter }, page, call)
      );
      if (!read.ok) return read;
      const { entries, last } = read.value;
      return { ...read, value: { issues: entries, totalCount: last.totalCount } };
    },

    async readIssueBlockedBy(number, { pageSize, ...options } = {}) {
      const path = `${repositoryPath}/issues/${issueNumber(number)}/dependencies/blocked_by`;
      const read = await readPages(1, pageBounds(pageSize), options, (page, size, call) =>
        requests.restPage(path, { number: page, size }, restIssuePage, call)
      );
      return read.ok ? { ...read, value: read.value.entries } : read;
    },
  };
}
