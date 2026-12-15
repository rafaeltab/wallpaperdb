import { isDeepStrictEqual } from 'node:util';
import type { GitHubDsl } from '@wallpaperdb/github-tester';
import type { CheckFacts, IssueFacts, PullRequestFacts } from './described-facts.js';

const checkStatuses = ['IN_PROGRESS', 'PENDING', 'QUEUED', 'REQUESTED', 'WAITING'] as const;

const known = <Facts extends object>(facts: Facts) =>
  // biome-ignore lint/plugin/noTypeAssertion: Object.fromEntries returns a string-keyed record rather than the facts' field names
  Object.fromEntries(
    Object.entries(facts).filter(([, value]) => value !== undefined)
  ) as Partial<Facts>;

/**
 * States facts about the repository to the simulated GitHub, each only once. Facts that are left
 * out stay as they were stated before.
 */
export function statedGitHub(github: GitHubDsl, base: string) {
  const issues = new Map<number, IssueFacts>();
  const pullRequests = new Map<number, PullRequestFacts & { readonly linked: readonly number[] }>();
  const heads = new Map<string, string>();
  const stacks = new Map<number, readonly number[]>();
  const rewritten = new Set<string>();
  /** Whether the Project lists an item it holds. An item it does not list is archived. */
  const onProject = new Map<number, boolean>();
  let defaultBranch = { name: 'main', tip: base };

  function stateDefaultBranch(branch: { readonly name?: string; readonly tip?: string }) {
    defaultBranch = {
      name: branch.name ?? defaultBranch.name,
      tip: branch.tip ?? defaultBranch.tip,
    };
    github.setDefaultBranch(defaultBranch);
  }

  function ensureIssue(number: number, author?: string) {
    if (issues.has(number)) return;
    github.createIssue({ number, author });
    issues.set(number, { number });
  }

  function stateProjectItem(number: number, listed: boolean) {
    if (onProject.get(number) === listed) return;
    if (!onProject.has(number)) github.addProjectItem(number);
    else if (listed) github.restoreProjectItem(number);
    if (!listed) github.archiveProjectItem(number);
    onProject.set(number, listed);
  }

  function choose(number: number, choices: NonNullable<IssueFacts['choices']>) {
    const chosen = issues.get(number)?.choices ?? {};
    if (!onProject.has(number) && Object.values(choices).every((option) => option === null)) return;
    stateProjectItem(number, onProject.get(number) ?? false);
    for (const [field, option] of Object.entries(choices))
      if ((chosen[field] ?? null) !== option) github.setProjectFieldValue(number, field, option);
  }

  function block(number: number, blockers: NonNullable<IssueFacts['blockers']>) {
    const others = blockers.filter((blocker) => blocker.number !== number);
    for (const blocker of issues.get(number)?.blockers ?? [])
      github.removeBlockedBy(number, blocker.number);
    for (const blocker of others) {
      ensureIssue(blocker.number);
      if (blocker.state) stateIssue({ number: blocker.number, state: blocker.state });
      github.addBlockedBy(number, blocker.number);
    }
  }

  function stateIssue({ number, closedBy: _closedBy, ...told }: IssueFacts) {
    ensureIssue(number, told.author);
    const facts = known(told);
    const earlier = issues.get(number);
    const before = new Map<string, unknown>(Object.entries(earlier ?? {}));
    // biome-ignore lint/plugin/noTypeAssertion: Object.fromEntries returns a string-keyed record rather than the facts' field names
    const changed = Object.fromEntries(
      Object.entries(facts).filter(([name, value]) => !isDeepStrictEqual(before.get(name), value))
    ) as Partial<IssueFacts>;
    const { author: _author, labels, parent, blockers, choices, ...changes } = changed;
    for (const { name, color } of labels ?? []) if (color) github.setLabel(name, { color });
    if (labels || Object.keys(changes).length > 0)
      github.updateIssue(number, { ...changes, labels: labels?.map(({ name }) => name) });
    if (parent !== undefined) {
      if (parent !== null) ensureIssue(parent);
      github.setIssueParent(number, parent);
    }
    if (blockers) block(number, blockers);
    if (choices) choose(number, choices);
    issues.set(number, {
      ...earlier,
      ...facts,
      number,
      choices: choices ? { ...earlier?.choices, ...choices } : earlier?.choices,
    });
  }

  function stateChecks(commit: string, checks: readonly CheckFacts[]) {
    for (const { name, context, status, state, conclusion, detailsUrl } of checks) {
      if (name === undefined) {
        github.setCommitStatus(commit, context ?? 'status', { state });
        continue;
      }
      const running = checkStatuses.find((possible) => possible === status);
      github.startCheck(commit, name, { status: running, detailsUrl });
      if (conclusion) github.completeCheck(commit, name, { conclusion });
    }
  }

  function issuesClosedBy({ number, closingIssues = [] }: PullRequestFacts) {
    const toldByIssue = [...issues.values()].flatMap((issue) =>
      issue.closedBy?.some((closing) => closing.number === number) ? [issue.number] : []
    );
    return [...new Set([...closingIssues, ...toldByIssue])].sort((left, right) => left - right);
  }

  function stateBranches(
    { headRefName, headRefOid, baseRefName, baseRefOid }: OpenedPullRequest,
    stacked: boolean
  ) {
    const onDefault = baseRefName === defaultBranch.name;
    if (!onDefault && !heads.has(baseRefName) && baseRefOid) {
      github.forceMoveBranch(baseRefName, baseRefOid);
      heads.set(baseRefName, baseRefOid);
    }
    if (!onDefault && stacked && heads.get(headRefName) !== headRefOid)
      github.forceMoveBranch(headRefName, baseRefName);
    heads.set(headRefName, headRefOid);
  }

  /** `stacked` tells whether the pull request builds on its base branch. */
  function statePullRequest(told: PullRequestFacts, stacked: boolean) {
    const earlier = pullRequests.get(told.number);
    const facts = opened({ ...earlier, ...known(told), number: told.number });
    const linked = issuesClosedBy(facts);
    if (isDeepStrictEqual(earlier, { ...facts, linked })) return;
    const { number, state, headRefName, labels = [], mergeCommit, checks = [], ...rest } = facts;
    const { author, closingIssues: _closingIssues, ...changes } = rest;
    for (const closed of linked) ensureIssue(closed);
    for (const { name, color } of labels) if (color) github.setLabel(name, { color });
    stateBranches(facts, stacked);
    const stated = {
      ...changes,
      labels: labels.map(({ name }) => name),
      closingIssues: linked,
    };
    if (earlier) github.updatePullRequest(number, stated);
    else github.createPullRequest({ number, author, headRefName, ...stated });
    stateChecks(facts.headRefOid, checks);
    if (state !== 'OPEN' && (earlier?.state ?? 'OPEN') === 'OPEN') {
      if (state === 'CLOSED') github.closePullRequest(number);
      else {
        github.mergePullRequest(number, { commit: mergeCommit });
        // Merging closes these issues, and the script may describe them otherwise.
        for (const closed of linked) forget(closed);
      }
    }
    pullRequests.set(number, { ...facts, linked });
  }

  function forget(number: number) {
    const { state: _state, ...rest } = issues.get(number) ?? { number };
    issues.set(number, rest);
  }

  function stateClosing(number: number, closedBy: readonly PullRequestFacts[]) {
    ensureIssue(number);
    const before = issues.get(number)?.closedBy ?? [];
    issues.set(number, { ...issues.get(number), number, closedBy });
    for (const { number: closing } of before) {
      const stated = pullRequests.get(closing);
      if (stated) statePullRequest(stated, false);
    }
  }

  return {
    defaultBranch: () => defaultBranch,
    stateDefaultBranch,
    stateBranch(name: string, tip: string) {
      if (heads.get(name) === tip) return;
      github.forceMoveBranch(name, tip);
      heads.set(name, tip);
    },
    ensureIssue,
    stateIssue,
    stateClosing,
    pullRequest: (number: number) => pullRequests.get(number),
    statePullRequest,
    stateStack(number: number, members: readonly number[]) {
      const earlier = stacks.get(number) ?? [];
      if (isDeepStrictEqual(earlier, members)) return;
      const extended =
        earlier.length > 0 && isDeepStrictEqual(members.slice(0, earlier.length), earlier);
      if (extended) github.addToStack(number, members.slice(earlier.length));
      else github.createStack(members, { number });
      stacks.set(number, members);
    },
    knowStack: (number: number, members: readonly number[]) => void stacks.set(number, members),
    /** Records that the base of a pull request was rewritten from each of these commits. */
    stateRewrites(
      {
        number,
        baseRefName,
        baseRefOid,
      }: { number: number; baseRefName: string; baseRefOid: string },
      previous: readonly string[]
    ) {
      const told = previous.filter((oid) => !rewritten.has(`${number}/${oid}`));
      for (const oid of told) {
        rewritten.add(`${number}/${oid}`);
        github.forceMoveBranch(baseRefName, oid);
      }
      if (told.length > 0) github.forceMoveBranch(baseRefName, baseRefOid);
    },
    /** Dissolves every stated stack that holds the pull request, except these. */
    leaveStacks(pullRequest: number, remaining: readonly number[]) {
      for (const [number, members] of stacks) {
        if (remaining.includes(number) || !members.includes(pullRequest)) continue;
        github.dissolveStack(number);
        stacks.delete(number);
      }
    },
    stateMembers(current: ReadonlySet<number>, complete: boolean) {
      for (const number of current) stateProjectItem(number, true);
      if (!complete) return;
      for (const number of onProject.keys())
        if (!current.has(number)) stateProjectItem(number, false);
    },
  };
}

type OpenedPullRequest = PullRequestFacts &
  Required<Pick<PullRequestFacts, 'state' | 'headRefName' | 'headRefOid' | 'baseRefName'>>;

/** Fills in what GitHub knows of every pull request and the script did not tell. */
function opened(facts: PullRequestFacts): OpenedPullRequest {
  return {
    ...facts,
    state: facts.state ?? 'OPEN',
    headRefName: facts.headRefName ?? `factory/pr-${facts.number}`,
    headRefOid: facts.headRefOid ?? 'a'.repeat(40),
    baseRefName: facts.baseRefName ?? 'main',
  };
}
