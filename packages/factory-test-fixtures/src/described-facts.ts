import type { IssueChanges, NewPullRequest } from '@wallpaperdb/github-tester';
import { z } from 'zod';

const repositoryUrl = 'https://github.com/rafaeltab/wallpaperdb';

const connection = <Schema extends z.ZodTypeAny>(node: Schema) =>
  z
    .object({ nodes: z.array(node) })
    .default({ nodes: [] })
    .transform(({ nodes }): z.output<Schema>[] => nodes);
const reference = z.object({ number: z.number(), url: z.string() });
const label = z.object({ name: z.string(), color: z.string().optional() });
const choice = z.object({ name: z.string() }).nullish();
const login = z
  .object({ login: z.string() })
  .nullish()
  .transform((author) => author?.login);

const check = z.object({
  name: z.string().optional(),
  context: z.string().optional(),
  status: z.string().optional(),
  state: z.enum(['ERROR', 'EXPECTED', 'FAILURE', 'PENDING', 'SUCCESS']).optional(),
  conclusion: z
    .enum([
      'ACTION_REQUIRED',
      'CANCELLED',
      'FAILURE',
      'NEUTRAL',
      'SKIPPED',
      'STALE',
      'STARTUP_FAILURE',
      'SUCCESS',
      'TIMED_OUT',
    ])
    .nullish(),
  detailsUrl: z.string().nullish(),
});

export type CheckFacts = z.output<typeof check>;

/** What the script tells of a pull request. What it leaves out is `undefined`. */
export interface PullRequestFacts {
  readonly number: number;
  readonly state?: 'OPEN' | 'CLOSED' | 'MERGED';
  readonly author?: string;
  readonly title?: string;
  readonly isDraft?: boolean;
  readonly isCrossRepository?: boolean;
  readonly mergeable?: NewPullRequest['mergeable'];
  readonly reviewDecision?: NewPullRequest['reviewDecision'];
  readonly labels?: readonly z.output<typeof label>[];
  readonly headRefName?: string;
  readonly headRefOid?: string;
  readonly baseRefName?: string;
  readonly baseRefOid?: string;
  readonly closingIssues?: readonly number[];
  readonly mergeCommit?: string;
  readonly checks?: readonly CheckFacts[];
}

/** What the script tells of an issue. What it leaves out is `undefined`. */
export interface IssueFacts {
  readonly number: number;
  readonly author?: string;
  readonly title?: string;
  readonly body?: string;
  readonly state?: IssueChanges['state'];
  readonly labels?: readonly z.output<typeof label>[];
  readonly commentCount?: number;
  readonly parent?: number | null;
  readonly blockers?: readonly { readonly number: number; readonly state?: 'OPEN' | 'CLOSED' }[];
  /** The options the issue has chosen on the WallpaperDB Project. */
  readonly choices?: Readonly<Record<string, string | null>>;
  readonly closedBy?: readonly PullRequestFacts[];
}

function ownNumbers(kind: 'issues' | 'pull', urls: readonly { readonly url: string }[]) {
  const prefix = `${repositoryUrl}/${kind}/`;
  return urls.flatMap(({ url }) =>
    url.startsWith(prefix) ? [Number(url.slice(prefix.length))] : []
  );
}

const pullRequestContent = z
  .object({
    number: z.number(),
    title: z.string().optional(),
    isDraft: z.boolean().optional(),
    state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
    mergeable: z.enum(['CONFLICTING', 'MERGEABLE', 'UNKNOWN']).optional(),
    labels: connection(label),
    headRefName: z.string(),
    headRefOid: z.string(),
    baseRefName: z.string(),
    baseRefOid: z.string(),
    reviewDecision: z.enum(['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED']).nullish(),
    reviews: connection(z.never()),
    closingIssuesReferences: connection(reference),
    mergeCommit: z.object({ oid: z.string() }).nullish(),
    commits: connection(
      z.object({
        commit: z.object({
          statusCheckRollup: z
            .object({ contexts: connection(check) })
            .nullable()
            .optional(),
        }),
      })
    ),
  })
  .transform(
    ({
      reviews: _reviews,
      closingIssuesReferences,
      mergeCommit,
      commits,
      title,
      isDraft,
      mergeable,
      reviewDecision,
      ...described
    }): PullRequestFacts => ({
      ...described,
      title: title ?? `Pull request ${described.number}`,
      isDraft: isDraft ?? false,
      mergeable: mergeable ?? 'MERGEABLE',
      reviewDecision: reviewDecision ?? null,
      closingIssues: ownNumbers('issues', closingIssuesReferences),
      mergeCommit: mergeCommit?.oid,
      checks: commits.flatMap(({ commit }) => commit.statusCheckRollup?.contexts ?? []),
    })
  );

const issueContent = z
  .object({
    number: z.number(),
    title: z.string().optional(),
    body: z.string(),
    state: z.enum(['OPEN', 'CLOSED']),
    author: login,
    labels: connection(label),
    comments: z.object({ totalCount: z.number() }),
    parent: reference.nullable(),
    blockedBy: connection(reference),
    projectItems: connection(
      z.object({
        project: z.object({ number: z.number(), owner: z.object({ login: z.string() }) }),
        fieldValueByName: choice,
        priority: choice,
        size: choice,
      })
    ),
    closedByPullRequestsReferences: connection(pullRequestContent),
  })
  .transform(
    ({
      comments,
      parent,
      blockedBy,
      projectItems,
      closedByPullRequestsReferences,
      ...described
    }): IssueFacts => {
      const item = projectItems.find(
        ({ project }) => project.number === 7 && project.owner.login === 'rafaeltab'
      );
      return {
        ...described,
        title: described.title ?? `Issue ${described.number}`,
        commentCount: comments.totalCount,
        parent: parent?.number ?? null,
        blockers: blockedBy
          .filter(({ number }) => number !== described.number)
          .map(({ number }) => ({ number })),
        choices: item && {
          Status: item.fieldValueByName?.name ?? null,
          Priority: item.priority?.name ?? null,
          Size: item.size?.name ?? null,
        },
        closedBy: closedByPullRequestsReferences,
      };
    }
  );

const viewedPullRequest = z
  .object({
    url: z.string(),
    title: z.string().optional(),
    state: z.enum(['OPEN', 'CLOSED', 'MERGED']).optional(),
    author: login,
    isDraft: z.boolean().optional(),
    isCrossRepository: z.boolean().optional(),
    mergeable: z.enum(['CONFLICTING', 'MERGEABLE', 'UNKNOWN']).optional(),
    headRefName: z.string().optional(),
    headRefOid: z.string().optional(),
    baseRefName: z.string().optional(),
    baseRefOid: z.string().optional(),
    closingIssuesReferences: z.array(z.object({ url: z.string() })).optional(),
    statusCheckRollup: z.array(check).nullish(),
  })
  .transform(
    ({ url, closingIssuesReferences, statusCheckRollup, ...described }): PullRequestFacts => {
      const [number] = ownNumbers('pull', [{ url }]);
      if (number === undefined) throw new Error(`The script describes no pull request at ${url}`);
      return {
        ...described,
        number,
        closingIssues: closingIssuesReferences && ownNumbers('issues', closingIssuesReferences),
        checks: statusCheckRollup ?? undefined,
      };
    }
  );

const viewedIssue = z
  .object({
    number: z.number().optional(),
    title: z.string().optional(),
    body: z.string().optional(),
    state: z.enum(['OPEN', 'CLOSED']).optional(),
    author: login,
    labels: z.array(label).optional(),
    projectItems: z.array(z.object({ title: z.string(), status: choice })).optional(),
  })
  .transform(({ projectItems, ...described }): Partial<IssueFacts> => {
    const item = projectItems?.find(({ title }) => title === 'WallpaperDB');
    return { ...described, choices: item && { Status: item.status?.name ?? null } };
  });

export const described = { issueContent, pullRequestContent, viewedIssue, viewedPullRequest };
