import type { GitHubDsl, RecordedHttpRequest } from '@wallpaperdb/github-tester';
import { z } from 'zod';
import { described, type IssueFacts, type PullRequestFacts } from './described-facts.js';
import { statedGitHub } from './stated-github.js';

const repository = 'rafaeltab/wallpaperdb';
const repositoryPath = `repos/${repository}`;

export type AskScript = (args: string[], signal: AbortSignal) => Promise<unknown>;

const graphqlRequest = z.object({ query: z.string(), variables: z.record(z.unknown()) });

const index = z.array(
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

const contents = z.object({ data: z.object({ repository: z.record(z.unknown()) }) });

const merge = z.object({
  merged: z.boolean(),
  merge_commit_sha: z.string().nullish(),
  head: z.object({ sha: z.string() }).nullish(),
  base: z.object({ ref: z.string() }),
});

const stack = z.object({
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

function stackedState(
  state: 'open' | 'closed',
  mergedAt: string | null | undefined
): PullRequestFacts['state'] {
  if (mergedAt) return 'MERGED';
  return state === 'open' ? 'OPEN' : 'CLOSED';
}

const blocker = z.object({
  number: z.number(),
  state: z
    .enum(['open', 'closed'])
    .optional()
    .transform((state) => (state === undefined ? undefined : state === 'open' ? 'OPEN' : 'CLOSED')),
});

const statusAnswer = z.object({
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

const landedAnswer = z.object({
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
const comparisonAnswer = z.object({
  data: z.object({
    repository: z.object({
      topic: comparedPull,
      target: z.object({ target: z.object({ oid: z.string() }) }).nullable(),
      destination: comparedPull,
    }),
  }),
});

const historyAnswer = z.object({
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

interface Wanted {
  readonly issues: readonly number[];
  readonly pullRequests: readonly number[];
}

interface Selection extends Wanted {
  readonly issueFields: string;
  readonly pullRequestFields: string;
  readonly branches: readonly string[];
}

function selectedFields(query: string, fragment: string) {
  const [, body = ''] =
    new RegExp(`\\nfragment ${fragment} on \\w+ \\{\\n(.*?)\\n\\}`, 's').exec(query) ?? [];
  return [...body.matchAll(/^ {2}(\w+)/gm)].map(([, field]) => field).join(' ');
}

function selectionOf(query: string, variables: Record<string, unknown>): Selection {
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

/** What the script is asked with `gh issue view`, by the fields a selection asks of an issue. */
const viewedIssueFields: Readonly<Record<string, string>> = {
  'author body labels state title url': 'number,state,author,url,body,labels,title',
  'body number state url': 'number,url,body,state',
  'projectItems state': 'state,projectItems',
  state: 'number,state',
};

/** What the script is asked with `gh pr view`, by the fields a selection asks of a pull request. */
const viewedPullRequestFields: Readonly<Record<string, string>> = {
  'headRefName headRefOid state url': 'url,state,headRefOid,headRefName',
  'baseRefName headRefName headRefOid isCrossRepository state url':
    'number,url,state,isCrossRepository,headRefName,headRefOid,baseRefName',
  'baseRefName baseRefOid headRefName headRefOid mergeable state statusCheckRollup url':
    'url,headRefOid,headRefName,baseRefName,baseRefOid,state,mergeable,statusCheckRollup',
  'baseRefName headRefName headRefOid state url': 'url,headRefName,baseRefName,headRefOid,state',
  'baseRefName baseRefOid headRefName headRefOid isDraft mergeable state statusCheckRollup url':
    'url,headRefName,baseRefName,headRefOid,baseRefOid,state,mergeable,isDraft,statusCheckRollup',
  'author baseRefName baseRefOid headRefName headRefOid isCrossRepository state statusCheckRollup url':
    'number,url,state,isCrossRepository,headRefName,headRefOid,baseRefName,baseRefOid,statusCheckRollup,author',
};
const landingFields = 'closedByPullRequestsReferences state url';
const statusFields = 'projectItems url';

/**
 * Keeps the simulated GitHub equal to what the scripted `gh` describes. Before the simulated
 * GitHub answers a read, the script is asked for the same facts, so that its holds apply, and the
 * answer is stated to the tester.
 */
export function describedGitHub(github: GitHubDsl, ask: AskScript, base: string) {
  const stated = statedGitHub(github, base);
  let defaultBranchStated = false;

  async function merged(number: number, signal: AbortSignal) {
    const answer = merge.safeParse(await ask(['api', `${repositoryPath}/pulls/${number}`], signal));
    return answer.success ? answer.data : undefined;
  }

  /** The script compares only commits of its repository, and describes other layers as stacked. */
  async function standsOnItsBase(facts: PullRequestFacts, signal: AbortSignal) {
    const { baseRefName, baseRefOid, headRefOid } = facts;
    if (baseRefName === undefined || baseRefName === stated.defaultBranch().name) return false;
    if (baseRefOid === undefined) return true;
    const relation = z
      .object({ status: z.string() })
      .safeParse(
        await ask(['api', `${repositoryPath}/compare/${baseRefOid}...${headRefOid}`], signal)
      );
    return !relation.success || relation.data.status === 'ahead';
  }

  async function statePullRequests(facts: readonly PullRequestFacts[], signal: AbortSignal) {
    const ordered = [...facts].sort((left, right) => left.number - right.number);
    const complete: (readonly [PullRequestFacts, boolean])[] = [];
    for (const told of ordered) {
      const merging =
        told.state === 'MERGED' &&
        told.mergeCommit === undefined &&
        stated.pullRequest(told.number)?.state !== 'MERGED';
      const mergeCommit = merging
        ? ((await merged(told.number, signal))?.merge_commit_sha ?? undefined)
        : told.mergeCommit;
      complete.push([{ ...told, mergeCommit }, await standsOnItsBase(told, signal)]);
    }
    for (const [told, stacked] of complete) stated.statePullRequest(told, stacked);
  }

  async function contentsOf({ issues, pullRequests }: Wanted, fields: string, signal: AbortSignal) {
    if (issues.length + pullRequests.length === 0) return {};
    const query = [
      ...issues.map((number) => `i${number}:issue(number:${number})`),
      ...pullRequests.map((number) => `p${number}:pullRequest(number:${number})`),
    ].join(' ');
    return contents.parse(await ask(['api', 'graphql', '-f', `query=${query} ${fields}`], signal))
      .data.repository;
  }

  async function stateContents(wanted: Wanted, signal: AbortSignal, fields = '') {
    const found = await contentsOf(wanted, fields, signal);
    const issues = wanted.issues.flatMap((number) => {
      const told = described.issueContent.nullable().parse(found[`i${number}`] ?? null);
      return told?.number === number ? [told] : [];
    });
    const pullRequests = new Map<number, PullRequestFacts>();
    for (const number of wanted.pullRequests) {
      const told = described.pullRequestContent.nullable().parse(found[`p${number}`] ?? null);
      if (told) pullRequests.set(number, told);
    }
    for (const { number, author } of issues) stated.ensureIssue(number, author);
    for (const { number, closedBy = [] } of issues) {
      stated.stateClosing(number, closedBy);
      for (const told of closedBy)
        if (!pullRequests.has(told.number)) pullRequests.set(told.number, told);
    }
    await statePullRequests([...pullRequests.values()], signal);
    for (const told of issues) stated.stateIssue(told);
  }

  async function stateProject(filter: string, signal: AbortSignal) {
    const pages = index.parse(
      await ask(
        [
          'api',
          'graphql',
          '--paginate',
          '--slurp',
          '-f',
          `query=projectV2(number:7) query:${JSON.stringify(filter)}`,
        ],
        signal
      )
    );
    const branch = pages[0]?.data.repository?.defaultBranchRef;
    const defaultBranch = branch
      ? { name: branch.name, tip: branch.target.oid }
      : { name: 'main', tip: base };
    const members = pages.flatMap(({ data }) =>
      data.user.projectV2.items.nodes.map(({ content }) => content)
    );
    const numbers = (kind: 'Issue' | 'PullRequest') =>
      members.filter(({ __typename }) => __typename === kind).map(({ number }) => number);
    await stateContents({ issues: numbers('Issue'), pullRequests: numbers('PullRequest') }, signal);
    stated.stateDefaultBranch(defaultBranch);
    stated.stateMembers(new Set(members.map(({ number }) => number)), !filter.includes('is:'));
  }

  async function stateViewedIssue(number: number, fields: string, signal: AbortSignal) {
    const told = described.viewedIssue
      .nullable()
      .parse(
        await ask(['issue', 'view', String(number), '--repo', repository, '--json', fields], signal)
      );
    if (told && (told.number ?? number) === number) stated.stateIssue({ ...told, number });
  }

  async function viewedPullRequest(number: number, fields: string, signal: AbortSignal) {
    const told = described.viewedPullRequest
      .nullable()
      .parse(
        await ask(['pr', 'view', String(number), '--repo', repository, '--json', fields], signal)
      );
    return told?.number === number ? [told] : [];
  }

  async function stateProjectStatus(issue: number, signal: AbortSignal) {
    const query = `query=query { repository(owner:"rafaeltab",name:"wallpaperdb") { issue(number:${issue}) { projectItems(first:100) { nodes { fieldValueByName(name:"Status") } } } } }`;
    const { errors, data } = statusAnswer.parse(await ask(['api', 'graphql', '-f', query], signal));
    if (errors) {
      github.failNextRequest(
        { kind: 'graphql-errors', errors },
        { operation: 'selectIssuesAndPullRequests' }
      );
      return;
    }
    const [item] = data?.repository.issue.projectItems.nodes ?? [];
    stated.stateIssue({ number: issue, choices: { Status: item?.fieldValueByName?.name ?? null } });
  }

  async function stateMerge(number: number, signal: AbortSignal) {
    const answer = await merged(number, signal);
    if (!answer) return;
    const name = z
      .object({ default_branch: z.string() })
      .parse(await ask(['api', repositoryPath], signal)).default_branch;
    if (name !== stated.defaultBranch().name) stated.stateDefaultBranch({ name });
    if (stated.pullRequest(number) && !answer.merged) return;
    stated.statePullRequest(
      {
        number,
        state: answer.merged ? 'MERGED' : undefined,
        baseRefName: answer.base.ref,
        headRefOid: answer.head?.sha,
        mergeCommit: answer.merge_commit_sha ?? undefined,
      },
      false
    );
  }

  async function stateClosingPullRequests(number: number, signal: AbortSignal) {
    const query = `query=query { repository { issue(number:${number}) { closedByPullRequestsReferences } } }`;
    const { defaultBranchRef, issue } = landedAnswer.parse(
      await ask(['api', 'graphql', '-f', query], signal)
    ).data.repository;
    const closing = issue.closedByPullRequestsReferences.nodes;
    stated.stateClosing(number, closing);
    for (const pull of closing) await stateMerge(pull.number, signal);
    stated.stateIssue({ number, state: issue.state });
    stated.stateDefaultBranch({ name: defaultBranchRef.name, tip: defaultBranchRef.target.oid });
  }

  async function stateComparison(
    [pr, destination]: readonly number[],
    [target]: readonly string[],
    signal: AbortSignal
  ) {
    const answer = comparisonAnswer.parse(
      await ask(
        [
          'api',
          'graphql',
          '-f',
          'query=query FactoryRebaseWrite',
          '-F',
          `topic=${pr}`,
          '-F',
          `destination=${destination ?? pr}`,
          '-f',
          `qualified=refs/heads/${target}`,
          '-F',
          `withDestination=${destination !== undefined}`,
        ],
        signal
      )
    ).data.repository;
    const compared = [answer.topic, answer.destination].flatMap((pull) => (pull ? [pull] : []));
    await statePullRequests(compared, signal);
    if (target && answer.target) stated.stateBranch(target, answer.target.target.oid);
  }

  async function stateTargetHistory(number: number, signal: AbortSignal) {
    const { timelineItems, ...told } = historyAnswer.parse(
      await ask(
        ['api', 'graphql', '-f', 'query=query FactoryOldRebaseTarget', '-F', `number=${number}`],
        signal
      )
    ).data.repository.pullRequest;
    await statePullRequests([told], signal);
    stated.stateRewrites(
      told,
      timelineItems.nodes.flatMap(({ beforeCommit }) => (beforeCommit ? [beforeCommit.oid] : []))
    );
  }

  async function stateSelection(selection: Selection, signal: AbortSignal) {
    const { issues, pullRequests, branches, issueFields, pullRequestFields } = selection;
    if (branches.length > 0) return stateComparison(pullRequests, branches, signal);
    if (issueFields === landingFields) {
      for (const number of issues) await stateClosingPullRequests(number, signal);
      return;
    }
    if (issueFields === statusFields) {
      for (const number of issues) await stateProjectStatus(number, signal);
      return;
    }
    if (pullRequestFields.includes('latestBaseRefEvents')) {
      for (const number of pullRequests) await stateTargetHistory(number, signal);
      return;
    }
    const viewedIssue = viewedIssueFields[issueFields];
    if (viewedIssue) {
      for (const number of issues) await stateViewedIssue(number, viewedIssue, signal);
      return;
    }
    const viewedPulls = viewedPullRequestFields[pullRequestFields];
    if (viewedPulls && issues.length === 0) {
      const told: PullRequestFacts[] = [];
      for (const number of pullRequests)
        told.push(...(await viewedPullRequest(number, viewedPulls, signal)));
      return statePullRequests(told, signal);
    }
    const admission = issueFields.startsWith('author blockedBy body ');
    return stateContents(
      selection,
      signal,
      admission ? 'number url state body author { login } labels(first:100) { nodes { name }' : ''
    );
  }

  async function stateSearch(
    { head, base: onto }: Record<string, unknown>,
    query: string,
    signal: AbortSignal
  ) {
    const fields = selectedFields(query, 'PullRequestFields').replaceAll(' ', ',');
    const pulls = z
      .array(described.viewedPullRequest)
      .parse(
        await ask(
          [
            'pr',
            'list',
            '--repo',
            repository,
            '--state',
            'all',
            '--head',
            String(head),
            ...(onto ? ['--base', String(onto)] : []),
            '--json',
            fields,
          ],
          signal
        )
      );
    await statePullRequests(pulls, signal);
  }

  async function stateBlockers(number: number, signal: AbortSignal) {
    const pages = z
      .array(z.array(blocker))
      .parse(
        await ask(
          [
            'api',
            `${repositoryPath}/issues/${number}/dependencies/blocked_by`,
            '--paginate',
            '--slurp',
          ],
          signal
        )
      );
    stated.stateIssue({ number, blockers: pages.flat() } satisfies IssueFacts);
  }

  async function stateStacks(pullRequest: number, signal: AbortSignal) {
    const answer = z
      .array(stack)
      .safeParse(
        await ask(['api', `${repositoryPath}/stacks?pull_request=${pullRequest}`], signal)
      );
    const groups = answer.success ? answer.data : [];
    for (const { base: onto, pull_requests: members } of groups) {
      for (const [position, { number, state, merged_at: mergedAt, head }] of members.entries()) {
        if (stated.pullRequest(number)) continue;
        const [viewed] = await viewedPullRequest(
          number,
          'url,state,isCrossRepository,headRefName,headRefOid,baseRefName',
          signal
        );
        const below = members[position - 1];
        const told =
          state && viewed?.headRefOid !== head?.sha
            ? {
                number,
                state: stackedState(state, mergedAt),
                headRefOid: head?.sha,
                baseRefName: below ? stated.pullRequest(below.number)?.headRefName : onto?.ref,
              }
            : viewed;
        await statePullRequests([told ?? { number }], signal);
      }
    }
    stated.leaveStacks(
      pullRequest,
      groups.map(({ number }) => number)
    );
    for (const { number, pull_requests: members } of groups)
      stated.stateStack(
        number,
        members.map((member) => member.number)
      );
  }

  async function stateMain(signal: AbortSignal) {
    const { object } = z
      .object({ object: z.object({ sha: z.string() }) })
      .parse(await ask(['api', `${repositoryPath}/git/ref/heads/main`], signal));
    stated.stateDefaultBranch({ name: 'main', tip: object.sha });
  }

  async function beforeGraphql(body: string, signal: AbortSignal) {
    const { query, variables } = graphqlRequest.parse(JSON.parse(body));
    switch (/^query (\w+)/.exec(query)?.[1]) {
      case 'ReadProjectIndex':
        if (variables.after == null) await stateProject(String(variables.query ?? ''), signal);
        return;
      case 'SelectIssuesAndPullRequests':
        return stateSelection(selectionOf(query, variables), signal);
      case 'SelectPullRequests':
        return stateSearch(variables, query, signal);
      case 'ReadBranchRef':
        return stateMain(signal);
    }
  }

  async function beforeRequest(
    { method, path, body }: RecordedHttpRequest,
    signal: AbortSignal
  ): Promise<void> {
    if (path === '/graphql') return beforeGraphql(body, signal);
    if (method !== 'GET') return;
    const [, pullRequest] = /\/pulls\/(\d+)$/.exec(path) ?? [];
    if (pullRequest) return stateMerge(Number(pullRequest), signal);
    const [, blocked] = /\/issues\/(\d+)\/dependencies\/blocked_by/.exec(path) ?? [];
    if (blocked) return stateBlockers(Number(blocked), signal);
    const [, stacked] = /\/stacks\?(?:.*&)?pull_request=(\d+)/.exec(path) ?? [];
    if (stacked) return stateStacks(Number(stacked), signal);
  }

  return async (request: RecordedHttpRequest, signal: AbortSignal): Promise<void> => {
    await beforeRequest(request, signal);
    // A merge the script describes can have made the tip, so it is stated after the merge.
    if (!defaultBranchStated) stated.stateDefaultBranch({});
    defaultBranchStated = true;
  };
}
