import { z } from 'zod';
import type { PullRequestFacts } from './described-facts.js';

export const graphqlRequest = z.object({ query: z.string(), variables: z.record(z.unknown()) });

export const index = z.array(
  z.object({
    data: z.object({
      repository: z
        .object({
          defaultBranchRef: z.object({ name: z.string(), target: z.object({ oid: z.string() }) }),
        })
        .optional(),
      user: z.object({
        projectV2: z.object({
          items: z.object({
            nodes: z.array(
              z.object({
                content: z.object({
                  __typename: z.enum(['Issue', 'PullRequest']),
                  number: z.number(),
                }),
              })
            ),
          }),
        }),
      }),
    }),
  })
);

export const contents = z.object({ data: z.object({ repository: z.record(z.unknown()) }) });

export const merge = z.object({
  merged: z.boolean(),
  merge_commit_sha: z.string().nullish(),
  head: z.object({ sha: z.string() }).nullish(),
  base: z.object({ ref: z.string() }),
});

export const stack = z.object({
  number: z.number(),
  base: z.object({ ref: z.string() }).optional(),
  pull_requests: z.array(
    z.object({
      number: z.number(),
      state: z.enum(['open', 'closed']).optional(),
      merged_at: z.string().nullish(),
      head: z.object({ sha: z.string() }).optional(),
    })
  ),
});

export function stackedState(
  state: 'open' | 'closed',
  mergedAt: string | null | undefined
): PullRequestFacts['state'] {
  if (mergedAt) return 'MERGED';
  return state === 'open' ? 'OPEN' : 'CLOSED';
}

export const blocker = z.object({
  number: z.number(),
  state: z
    .enum(['open', 'closed'])
    .optional()
    .transform((state) => (state === undefined ? undefined : state === 'open' ? 'OPEN' : 'CLOSED')),
});

export const statusAnswer = z.object({
  errors: z.array(z.object({ message: z.string() })).optional(),
  data: z
    .object({
      repository: z.object({
        issue: z.object({
          projectItems: z.object({
            nodes: z.array(
              z.object({ fieldValueByName: z.object({ name: z.string() }).nullable() })
            ),
          }),
        }),
      }),
    })
    .nullable(),
});

export const landedAnswer = z.object({
  data: z.object({
    repository: z.object({
      defaultBranchRef: z.object({
        name: z.string(),
        target: z.object({ oid: z.string().optional() }),
      }),
      issue: z.object({
        state: z.enum(['OPEN', 'CLOSED']),
        closedByPullRequestsReferences: z.object({
          nodes: z.array(z.object({ number: z.number() })),
        }),
      }),
    }),
  }),
});

const comparedPull = z
  .object({
    number: z.number(),
    state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
    headRefName: z.string(),
    headRefOid: z.string(),
    baseRefName: z.string(),
  })
  .nullish();
export const comparisonAnswer = z.object({
  data: z.object({
    repository: z.object({
      topic: comparedPull,
      target: z.object({ target: z.object({ oid: z.string() }) }).nullable(),
      destination: comparedPull,
    }),
  }),
});

export const historyAnswer = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: z.object({
        number: z.number(),
        baseRefName: z.string(),
        baseRefOid: z.string(),
        headRefOid: z.string(),
        timelineItems: z.object({
          nodes: z.array(z.object({ beforeCommit: z.object({ oid: z.string() }).optional() })),
        }),
      }),
    }),
  }),
});

export interface Wanted {
  readonly issues: readonly number[];
  readonly pullRequests: readonly number[];
}

export interface Selection extends Wanted {
  readonly issueFields: string;
  readonly pullRequestFields: string;
  readonly branches: readonly string[];
}

export function selectedFields(query: string, fragment: string) {
  const [, body = ''] =
    new RegExp(`\\nfragment ${fragment} on \\w+ \\{\\n(.*?)\\n\\}`, 's').exec(query) ?? [];
  return [...body.matchAll(/^ {2}(\w+)/gm)].map(([, field]) => field).join(' ');
}

export function selectionOf(query: string, variables: Record<string, unknown>): Selection {
  const values = (name: RegExp) =>
    Object.entries(variables).flatMap(([variable, value]) => (name.test(variable) ? [value] : []));
  return {
    issues: z.array(z.number()).parse(values(/^issue\d+$/)),
    pullRequests: z.array(z.number()).parse(values(/^pullRequest\d+$/)),
    branches: z
      .array(z.string())
      .parse(values(/^branch\d+$/))
      .map((name) => name.replace(/^refs\/heads\//, '')),
    issueFields: selectedFields(query, 'IssueFields'),
    pullRequestFields: selectedFields(query, 'PullRequestFields'),
  };
}
