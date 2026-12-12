import { z } from 'zod';
import { connectionPage } from './connections.js';
import type { GitHub, GitHubConfig } from './contract.js';
import { named } from './names.js';
import { pullRequestNumber } from './numbers.js';
import { pageBounds, readPages } from './pagination.js';
import { pullRequestFragments, pullRequestSchema } from './pull-request.js';
import { fragmentDefinitions } from './related-objects.js';
import type { Requests } from './requests.js';
import { restPullRequest } from './rest-pull-request.js';

type PullRequestOperations = Pick<
  GitHub,
  'readPullRequest' | 'listPullRequests' | 'changePullRequestBase'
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

const readPullRequestData = z
  .object({ repository: z.object({ pullRequest: pullRequestSchema }) })
  .transform((data) => data.repository.pullRequest);

const pullRequestPage = z
  .object({ repository: z.object({ pullRequests: connectionPage(pullRequestSchema) }) })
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
      return requests.graphql(
        readPullRequestDocument,
        { ...repository, number: pullRequestNumber(number) },
        readPullRequestData,
        options
      );
    },

    async listPullRequests({ states, head, base, limit, pageSize, ...options } = {}) {
      const filter = { states: states ?? null, head: head ?? null, base: base ?? null };
      const read = await readPages(
        null as string | null,
        pageBounds(pageSize, limit),
        (after, first) =>
          requests.graphql(
            listPullRequestsDocument,
            { ...repository, first, after, ...filter },
            pullRequestPage,
            options
          )
      );
      if (!read.ok) return read;
      const { entries, last } = read.value;
      return { ...read, value: { pullRequests: entries, totalCount: last.totalCount } };
    },
  };
}
