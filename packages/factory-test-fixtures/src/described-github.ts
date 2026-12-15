import { isDeepStrictEqual } from 'node:util';
import type { GitHubDsl, RecordedHttpRequest } from '@wallpaperdb/github-tester';
import { z } from 'zod';

const connection = <Schema extends z.ZodTypeAny>(node: Schema) =>
  z
    .object({ nodes: z.array(node) })
    .default({ nodes: [] })
    .transform(({ nodes }): z.output<Schema>[] => nodes);
const reference = z.object({ number: z.number(), url: z.string() });
const label = z.object({ name: z.string(), color: z.string().optional() });
const choice = z.object({ name: z.string() }).nullish();

const checkStatus = z.enum(['IN_PROGRESS', 'PENDING', 'QUEUED', 'REQUESTED', 'WAITING']);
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

const pullRequest = z.object({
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
});

const issue = z.object({
  number: z.number(),
  title: z.string().optional(),
  body: z.string(),
  state: z.enum(['OPEN', 'CLOSED']),
  author: z.object({ login: z.string() }),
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
  closedByPullRequestsReferences: connection(pullRequest),
});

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
          items: connection(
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
  })
);

const contents = z.object({
  data: z.object({ repository: z.record(z.unknown()) }),
});

type Issue = z.output<typeof issue>;
type PullRequest = z.output<typeof pullRequest>;

export type AskScript = (args: string[], signal: AbortSignal) => Promise<unknown>;

interface Wanted {
  readonly issues: readonly number[];
  readonly pullRequests: readonly number[];
}

const graphqlRequest = z.object({ query: z.string(), variables: z.record(z.unknown()) });

/**
 * Keeps the simulated GitHub equal to what the scripted `gh` describes, while some reads still go
 * through `gh` and others through the SDK. Before the simulated GitHub answers a read, the script
 * is asked for the same facts, so that its holds apply, and the answer is stated to the tester.
 */
export function describedGitHub(github: GitHubDsl, ask: AskScript, base: string) {
  const statedIssues = new Map<number, Issue>();
  const blockersOf = new Map<number, readonly number[]>();
  const statedPullRequests = new Map<number, string>();
  /** The pull requests each issue was last described as closed by. */
  const closedBy = new Map<number, readonly number[]>();
  const issueNumbers = new Set<number>();
  const listed = new Set<number>();
  const choices = new Map<string, string | null>();
  const heads = new Map<string, string>();
  let defaultBranch = { name: 'main', tip: base };

  function ensureIssue(number: number, author?: string) {
    if (issueNumbers.has(number)) return;
    github.createIssue({ number, author });
    issueNumbers.add(number);
  }

  function choose(number: number, field: string, option: string | null) {
    const key = `${number}/${field}`;
    if ((choices.get(key) ?? null) === option) return;
    github.setProjectFieldValue(number, field, option);
    choices.set(key, option);
  }

  function stateIssue(described: Issue) {
    const { number, title, body, state, labels, comments, parent, blockedBy, projectItems } =
      described;
    if (isDeepStrictEqual(statedIssues.get(number), described)) return;
    for (const { name, color } of labels) if (color) github.setLabel(name, { color });
    github.updateIssue(number, {
      title: title ?? `Issue ${number}`,
      body,
      state,
      labels: labels.map(({ name }) => name),
      commentCount: comments.totalCount,
    });
    if (parent) ensureIssue(parent.number);
    github.setIssueParent(number, parent?.number ?? null);
    for (const blocker of blockersOf.get(number) ?? []) github.removeBlockedBy(number, blocker);
    const blockers = blockedBy.map((blocker) => blocker.number).filter((n) => n !== number);
    for (const blocker of blockers) {
      ensureIssue(blocker);
      github.addBlockedBy(number, blocker);
    }
    blockersOf.set(number, blockers);
    const item = projectItems.find(
      ({ project }) => project.number === 7 && project.owner.login === 'rafaeltab'
    );
    if (item) {
      github.addProjectItem(number);
      choose(number, 'Status', item.fieldValueByName?.name ?? null);
      choose(number, 'Priority', item.priority?.name ?? null);
      choose(number, 'Size', item.size?.name ?? null);
    }
    statedIssues.set(number, described);
  }

  function stateChecks(commit: string, checks: readonly z.output<typeof check>[]) {
    for (const { name, context, status, state, conclusion, detailsUrl } of checks) {
      if (name === undefined) {
        github.setCommitStatus(commit, context ?? 'status', { state });
        continue;
      }
      const running = checkStatus.safeParse(status).data;
      github.startCheck(commit, name, { status: running, detailsUrl });
      if (conclusion) github.completeCheck(commit, name, { conclusion });
    }
  }

  function issuesClosedBy({ number, closingIssuesReferences }: PullRequest) {
    const describedByIssue = [...closedBy].flatMap(([closed, by]) =>
      by.includes(number) ? [closed] : []
    );
    const own = closingIssuesReferences.filter(({ url }) =>
      url.startsWith('https://github.com/rafaeltab/wallpaperdb/')
    );
    return [...new Set([...own.map((closed) => closed.number), ...describedByIssue])].sort(
      (left, right) => left - right
    );
  }

  function statePullRequest(described: PullRequest, onItsBase: boolean) {
    const { number, headRefName, headRefOid, baseRefName, baseRefOid, state, labels } = described;
    const closingIssues = issuesClosedBy(described);
    const key = JSON.stringify([described, closingIssues]);
    const earlier = statedPullRequests.get(number);
    if (earlier === key) return;
    for (const closed of closingIssues) ensureIssue(closed);
    for (const { name, color } of labels) if (color) github.setLabel(name, { color });
    const onDefault = baseRefName === defaultBranch.name;
    if (!onDefault && !heads.has(baseRefName)) {
      github.forceMoveBranch(baseRefName, baseRefOid);
      heads.set(baseRefName, baseRefOid);
    }
    if (!onDefault && onItsBase && heads.get(headRefName) !== headRefOid)
      github.forceMoveBranch(headRefName, baseRefName);
    heads.set(headRefName, headRefOid);
    const changes = {
      title: described.title ?? `Pull request ${number}`,
      isDraft: described.isDraft ?? false,
      mergeable: described.mergeable ?? 'MERGEABLE',
      reviewDecision: described.reviewDecision ?? null,
      labels: labels.map(({ name }) => name),
      closingIssues,
      baseRefName,
      headRefOid,
    } as const;
    if (earlier === undefined) github.createPullRequest({ number, headRefName, ...changes });
    else github.updatePullRequest(number, changes);
    stateChecks(
      headRefOid,
      described.commits.flatMap(({ commit }) => commit.statusCheckRollup?.contexts ?? [])
    );
    if (state === 'CLOSED') github.closePullRequest(number);
    if (state === 'MERGED') {
      github.mergePullRequest(number, { commit: described.mergeCommit?.oid });
      // Merging closes these issues, and the script may describe them otherwise.
      for (const closed of closingIssues) statedIssues.delete(closed);
    }
    statedPullRequests.set(number, key);
  }

  /** The script compares only commits of its repository, and describes other layers as stacked. */
  async function standsOnItsBase(described: PullRequest, signal: AbortSignal) {
    const { baseRefName, baseRefOid, headRefOid } = described;
    if (baseRefName === defaultBranch.name) return false;
    const relation = z
      .object({ status: z.string() })
      .safeParse(
        await ask(
          ['api', `repos/rafaeltab/wallpaperdb/compare/${baseRefOid}...${headRefOid}`],
          signal
        )
      );
    return !relation.success || relation.data.status === 'ahead';
  }

  async function contentsOf({ issues, pullRequests }: Wanted, signal: AbortSignal) {
    if (issues.length + pullRequests.length === 0) return {};
    const query = [
      ...issues.map((number) => `i${number}:issue(number:${number})`),
      ...pullRequests.map((number) => `p${number}:pullRequest(number:${number})`),
    ].join(' ');
    return contents.parse(await ask(['api', 'graphql', '-f', `query=${query}`], signal)).data
      .repository;
  }

  async function state(wanted: Wanted, signal: AbortSignal) {
    const found = await contentsOf(wanted, signal);
    const issues = wanted.issues.flatMap((number) => {
      const described = issue.nullable().parse(found[`i${number}`] ?? null);
      return described?.number === number ? [described] : [];
    });
    const pullRequests = new Map<number, PullRequest>();
    for (const number of wanted.pullRequests) {
      const described = pullRequest.nullable().parse(found[`p${number}`] ?? null);
      if (described) pullRequests.set(number, described);
    }
    for (const { number, closedByPullRequestsReferences } of issues) {
      closedBy.set(
        number,
        closedByPullRequestsReferences.map((described) => described.number)
      );
      for (const described of closedByPullRequestsReferences)
        if (!pullRequests.has(described.number)) pullRequests.set(described.number, described);
    }
    const stacked = new Map<number, boolean>();
    for (const described of pullRequests.values())
      stacked.set(described.number, await standsOnItsBase(described, signal));
    const ordered = [...pullRequests.values()].sort((left, right) => left.number - right.number);
    for (const described of issues) ensureIssue(described.number, described.author.login);
    for (const described of ordered)
      statePullRequest(described, stacked.get(described.number) ?? false);
    for (const described of issues) stateIssue(described);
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
    defaultBranch = branch
      ? { name: branch.name, tip: branch.target.oid }
      : { name: 'main', tip: base };
    const members = pages.flatMap(({ data }) =>
      data.user.projectV2.items.map(({ content }) => content)
    );
    const numbers = (kind: 'Issue' | 'PullRequest') =>
      members.filter(({ __typename }) => __typename === kind).map(({ number }) => number);
    await state({ issues: numbers('Issue'), pullRequests: numbers('PullRequest') }, signal);
    github.setDefaultBranch(defaultBranch);
    const current = new Set(members.map(({ number }) => number));
    for (const number of current) {
      if (listed.has(number)) continue;
      github.addProjectItem(number);
      listed.add(number);
    }
    if (filter.includes('is:')) return;
    for (const number of listed) {
      if (current.has(number)) continue;
      github.archiveProjectItem(number);
      listed.delete(number);
    }
  }

  return async ({ path, body }: RecordedHttpRequest, signal: AbortSignal): Promise<void> => {
    if (path !== '/graphql') return;
    const { query, variables } = graphqlRequest.parse(JSON.parse(body));
    if (query.startsWith('query ReadProjectIndex(')) {
      if (variables.after == null) await stateProject(String(variables.query ?? ''), signal);
      return;
    }
    if (!query.startsWith('query SelectIssuesAndPullRequests(')) return;
    const named = (variable: RegExp) =>
      Object.entries(variables).flatMap(([name, value]) =>
        variable.test(name) ? [z.number().parse(value)] : []
      );
    await state({ issues: named(/^issue\d+$/), pullRequests: named(/^pullRequest\d+$/) }, signal);
  };
}
