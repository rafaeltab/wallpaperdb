import { z } from 'zod';
import type {
  GitHub,
  GitHubConfig,
  GitHubResult,
  GraphqlErrorDetail,
  IssueAndPullRequestLookups,
  IssueLookup,
  IssueReadOptions,
  PullRequestLookup,
} from './contract.js';
import {
  issueFragments,
  issueSchema,
  projectFieldDeclarations,
  projectFieldVariables,
} from './issue.js';
import { issueNumber, pullRequestNumber } from './numbers.js';
import { pullRequestFragments, pullRequestSchema } from './pull-request.js';
import { fragmentDefinitions } from './related-objects.js';
import type { Requests } from './requests.js';

type BatchedReads = Pick<GitHub, 'readIssues' | 'readPullRequests' | 'readIssuesAndPullRequests'>;

interface Wanted {
  readonly issues: readonly number[];
  readonly pullRequests: readonly number[];
}

const issueAlias = (index: number) => `issue${index}`;
const pullRequestAlias = (index: number) => `pullRequest${index}`;

const selection = (alias: string, field: string, fragment: string) => `
    ${alias}: ${field}(number: $${alias}) {
      ...${fragment}
    }`;

/** Selects each wanted item under a name of its own, the issues before the pull requests. */
function batchDocument(name: string, wanted: Wanted, projectFields: readonly string[]): string {
  const issues = wanted.issues.map((_, index) => issueAlias(index));
  const pullRequests = wanted.pullRequests.map((_, index) => pullRequestAlias(index));
  const declarations = [...issues, ...pullRequests].map((alias) => `, $${alias}: Int!`).join('');
  const selections = [
    ...issues.map((alias) => selection(alias, 'issue', 'IssueFields')),
    ...pullRequests.map((alias) => selection(alias, 'pullRequest', 'PullRequestFields')),
  ].join('');
  const fragments = fragmentDefinitions(
    issues.length > 0 ? issueFragments(projectFields) : [],
    pullRequests.length > 0 ? pullRequestFragments : []
  );
  return `query ${name}($owner: String!, $name: String!${declarations}${projectFieldDeclarations(projectFields)}) {
  repository(owner: $owner, name: $name) {${selections}
  }
  rateLimit {
    cost
  }
}

${fragments}`;
}

function aliased<Item extends z.ZodTypeAny>(
  numbers: readonly number[],
  alias: (index: number) => string,
  item: Item
) {
  return z.object({
    repository: z.object(
      Object.fromEntries(numbers.map((_, index) => [alias(index), item.nullable()]))
    ),
  });
}

function lookupsSchema(wanted: Wanted, projectFields: readonly string[]) {
  return z.intersection(
    aliased(wanted.issues, issueAlias, issueSchema(projectFields)).transform(({ repository }) => ({
      issues: wanted.issues.map(
        (number, index): IssueLookup => ({ number, issue: repository[issueAlias(index)] })
      ),
    })),
    aliased(wanted.pullRequests, pullRequestAlias, pullRequestSchema).transform(
      ({ repository }) => ({
        pullRequests: wanted.pullRequests.map(
          (number, index): PullRequestLookup => ({
            number,
            pullRequest: repository[pullRequestAlias(index)],
          })
        ),
      })
    )
  );
}

/** GitHub answers `null` for an item it does not have and names it in a `NOT_FOUND` error. */
function reportsMissingItem({ type, path }: GraphqlErrorDetail): boolean {
  return (
    type === 'NOT_FOUND' &&
    path?.length === 2 &&
    path[0] === 'repository' &&
    /^(issue|pullRequest)\d+$/.test(String(path[1]))
  );
}

function variables(wanted: Wanted): Record<string, number> {
  return Object.fromEntries([
    ...wanted.issues.map((number, index) => [issueAlias(index), number]),
    ...wanted.pullRequests.map((number, index) => [pullRequestAlias(index), number]),
  ]);
}

function atLeastOne(numbers: readonly number[], message: string): readonly number[] {
  if (numbers.length === 0) throw new RangeError(message);
  return numbers;
}

export function batchedReads(requests: Requests, config: GitHubConfig): BatchedReads {
  const repository = { owner: config.owner, name: config.repository };

  function read(
    name: string,
    wanted: Wanted,
    { projectFields = [], ...options }: IssueReadOptions
  ): Promise<GitHubResult<IssueAndPullRequestLookups>> {
    const selected = wanted.issues.length > 0 ? projectFields : [];
    return requests.graphql(
      batchDocument(name, wanted, selected),
      { ...repository, ...variables(wanted), ...projectFieldVariables(selected) },
      lookupsSchema(wanted, selected),
      options,
      reportsMissingItem
    );
  }

  return {
    async readIssues(numbers, options = {}) {
      atLeastOne(numbers, 'Reading issues needs at least one issue number.');
      const wanted = { issues: numbers.map(issueNumber), pullRequests: [] };
      const found = await read('ReadIssues', wanted, options);
      return found.ok ? { ...found, value: found.value.issues } : found;
    },

    async readPullRequests(numbers, options = {}) {
      atLeastOne(numbers, 'Reading pull requests needs at least one pull request number.');
      const wanted = { issues: [], pullRequests: numbers.map(pullRequestNumber) };
      const found = await read('ReadPullRequests', wanted, options);
      return found.ok ? { ...found, value: found.value.pullRequests } : found;
    },

    async readIssuesAndPullRequests({ issues = [], pullRequests = [] }, options = {}) {
      atLeastOne(
        [...issues, ...pullRequests],
        'Reading issues and pull requests needs at least one number.'
      );
      const wanted = {
        issues: issues.map(issueNumber),
        pullRequests: pullRequests.map(pullRequestNumber),
      };
      return read('ReadIssuesAndPullRequests', wanted, options);
    },
  };
}
