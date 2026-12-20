import { z } from 'zod';
import type { GitHub, GitHubConfig, PullRequestSelection } from '../contract.js';
import { foundOr, reportsMissing } from '../failures/missing-objects.js';
import { named } from '../objects/names.js';
import { pullRequestNumber } from '../objects/numbers.js';
import { fragmentDefinitions } from '../objects/related-objects.js';
import { connectionPage } from '../transport/connections.js';
import { fieldsOf } from '../transport/field-selection.js';
import { pageBounds, readPages } from '../transport/pagination.js';
import type { Requests } from '../transport/requests.js';
import { pullRequestFragments, pullRequestSchema } from './pull-request.js';
import { pullRequestMerge } from './pull-request-merge.js';
import { restPullRequest } from './rest-pull-request.js';
import {
  type SelectedPullRequest,
  selectedPullRequestFragments,
  selectedPullRequestSchema,
} from './selected-pull-request.js';

type PullRequestOperations = Pick<
  GitHub,
  | 'readPullRequest'
  | 'listPullRequests'
  | 'selectPullRequests'
  | 'readPullRequestMerge'
  | 'changePullRequestBase'
>;

const fragments = fragmentDefinitions(pullRequestFragments);

const readPullRequestDocument = `query ReadPullRequest($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      ...PullRequestFields
    }
  }
  rateLimit {
    cost
  }
}

${fragments}`;

const listPullRequestsDocument = `query ListPullRequests($owner: String!, $name: String!, $first: Int!, $after: String, $states: [PullRequestState!], $head: String, $base: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: $first, after: $after, states: $states, headRefName: $head, baseRefName: $base, orderBy: { field: CREATED_AT, direction: ASC }) {
      totalCount
      nodes {
        ...PullRequestFields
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

${fragments}`;

const selectPullRequestsDocument = (
  definitions: readonly string[]
) => `query SelectPullRequests($owner: String!, $name: String!, $first: Int!, $after: String, $states: [PullRequestState!], $head: String, $base: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: $first, after: $after, states: $states, headRefName: $head, baseRefName: $base, orderBy: { field: CREATED_AT, direction: DESC }) {
      totalCount
      nodes {
        ...PullRequestFields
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

${fragmentDefinitions(definitions)}`;

const readPullRequestData = z
  .object({ repository: z.object({ pullRequest: pullRequestSchema.nullable() }) })
  .transform((data) => data.repository.pullRequest);

const pullRequestPage = <Node extends z.ZodTypeAny>(node: Node) =>
  z
    .object({ repository: z.object({ pullRequests: connectionPage(node) }) })
    .transform((data) => data.repository.pullRequests);

export function pullRequestOperations(
  requests: Requests,
  config: GitHubConfig
): PullRequestOperations {
  const repository = { owner: config.owner, name: config.repository };
  const pullsPath = `repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repository)}/pulls`;
  return {
    async changePullRequestBase(number, base, options = {}) {
      return requests.rest(
        {
          method: 'PATCH',
          path: `${pullsPath}/${pullRequestNumber(number)}`,
          body: { base: named(base, 'A base') },
        },
        restPullRequest,
        options
      );
    },

    async readPullRequest(number, options = {}) {
      const wanted = pullRequestNumber(number);
      const read = await requests.graphql(
        readPullRequestDocument,
        { ...repository, number: wanted },
        readPullRequestData,
        options,
        reportsMissing('repository', 'pullRequest')
      );
      return foundOr(read, `The repository has no pull request ${wanted}.`);
    },

    async listPullRequests({ states, head, base, limit, pageSize, ...options } = {}) {
      const filter = { states: states ?? null, head: head ?? null, base: base ?? null };
      const read = await readPages(
        null,
        pageBounds(pageSize, limit),
        options,
        (after: string | null, first, call) =>
          requests.graphql(
            listPullRequestsDocument,
            { ...repository, first, after, ...filter },
            pullRequestPage(pullRequestSchema),
            call
          )
      );
      if (!read.ok) return read;
      const { entries, last } = read.value;
      return { ...read, value: { pullRequests: entries, totalCount: last.totalCount } };
    },

    async selectPullRequests<Field extends keyof SelectedPullRequest>({
      fields,
      states,
      head,
      base,
      limit,
      pageSize,
      ...options
    }: PullRequestSelection<Field>) {
      if (fields.length === 0) {
        throw new RangeError('Selecting pull requests needs at least one field.');
      }
      const document = selectPullRequestsDocument(selectedPullRequestFragments(fields));
      const page = pullRequestPage(
        fieldsOf<SelectedPullRequest, Field>(selectedPullRequestSchema.shape, fields)
      );
      const filter = { states: states ?? null, head: head ?? null, base: base ?? null };
      const read = await readPages(
        null,
        pageBounds(pageSize, limit),
        options,
        (after: string | null, first, call) =>
          requests.graphql(document, { ...repository, first, after, ...filter }, page, call)
      );
      if (!read.ok) return read;
      const { entries, last } = read.value;
      return { ...read, value: { pullRequests: entries, totalCount: last.totalCount } };
    },

    async readPullRequestMerge(number, options = {}) {
      return requests.rest(
        { method: 'GET', path: `${pullsPath}/${pullRequestNumber(number)}` },
        pullRequestMerge,
        options
      );
    },
  };
}
