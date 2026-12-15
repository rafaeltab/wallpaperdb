import { type protocol, simulatedGitHub } from '@wallpaperdb/factory-test-fixtures';
import type {
  GitHub,
  GitHubFailure,
  Issue,
  ItemRead,
  ProjectIndex,
  SelectedPullRequest,
} from '@wallpaperdb/github-sdk';
import { type GitHubTester, type ProtocolDriver, sdkDriver } from '@wallpaperdb/github-tester';

export type Host = Awaited<ReturnType<typeof protocol>>;

/** A simulated GitHub of this project, whose clock moves only when a scenario advances it. */
export async function withSimulatedGitHub(
  now: string,
  work: (github: GitHubTester) => Promise<void>,
  driver: ProtocolDriver = sdkDriver()
) {
  const github = await simulatedGitHub({ driver, now: Date.parse(now) });
  try {
    await work(github);
  } finally {
    await github.stop();
  }
}

/** The items one batched read names and the fields it asks for. */
export interface Selected {
  readonly issues: { readonly numbers: readonly number[]; readonly fields: readonly string[] };
  readonly pullRequests: Selected['issues'];
}

/** Why an item cannot be read, or fields the simulated GitHub cannot hold. */
export type Change<Item> = { readonly failure: GitHubFailure } | { readonly fields: Partial<Item> };

export const missing: Change<never> = {
  failure: { kind: 'not-found', status: 200, message: 'Could not resolve to an item' },
};

function changed<Item, Field extends keyof Item>(
  read: ItemRead<Pick<Item, Field>>,
  change: Change<Item> | undefined
): ItemRead<Pick<Item, Field>> {
  if (!change || !read.ok) return read;
  return 'failure' in change
    ? { number: read.number, ok: false, failure: change.failure }
    : { ...read, item: { ...read.item, ...change.fields } };
}

export interface Search {
  readonly head?: string;
  readonly base?: string;
  readonly fields: readonly string[];
}

export interface Interception {
  /** Runs before GitHub receives a batched read. */
  beforeSelection?(selected: Selected): Promise<void> | void;
  /** Runs once GitHub answered a batched read, before the answer is passed on. */
  afterSelection?(selected: Selected): Promise<void> | void;
  /** What GitHub answers differently about one issue of a batched read. */
  issue?(number: number): Change<Issue> | undefined;
  /** What GitHub answers differently about one pull request of a batched read or a search. */
  pullRequest?(number: number): Change<SelectedPullRequest> | undefined;
  beforeSearch?(search: Search): void;
  beforeIndex?(query: string): Promise<void> | void;
  /** Changes what GitHub answers as the Project's items. */
  index?(index: ProjectIndex): ProjectIndex;
  /** Items in a page of the Project. */
  readonly pageSize?: number;
}

const nothing = { numbers: [], fields: [] };

/** A GitHub whose batched reads and Project reads a test observes, holds or changes. */
export function intercepted(github: GitHub, interception: Interception): GitHub {
  return {
    ...github,
    async readProjectIndex(options = {}) {
      await interception.beforeIndex?.(options.query ?? '');
      const { pageSize = options.pageSize } = interception;
      const result = await github.readProjectIndex({ ...options, pageSize });
      return result.ok && interception.index
        ? { ...result, value: interception.index(result.value) }
        : result;
    },
    async selectPullRequests(search) {
      const { head, base, fields } = search;
      interception.beforeSearch?.({ head, base, fields });
      const result = await github.selectPullRequests(search);
      if (!result.ok) return result;
      const pullRequests = result.value.pullRequests.map((item) => {
        const { url } = item as Partial<SelectedPullRequest>;
        const number = Number(url?.split('/').at(-1));
        const change = interception.pullRequest?.(number);
        return change && 'fields' in change ? { ...item, ...change.fields } : item;
      });
      return { ...result, value: { ...result.value, pullRequests } };
    },
    async selectIssuesAndPullRequests(selection, options) {
      const selected = {
        issues: selection.issues ?? nothing,
        pullRequests: selection.pullRequests ?? nothing,
      };
      await interception.beforeSelection?.(selected);
      const result = await github.selectIssuesAndPullRequests(selection, options);
      await interception.afterSelection?.(selected);
      if (!result.ok) return result;
      return {
        ...result,
        value: {
          ...result.value,
          issues: result.value.issues.map((read) =>
            changed(read, interception.issue?.(read.number))
          ),
          pullRequests: result.value.pullRequests.map((read) =>
            changed(read, interception.pullRequest?.(read.number))
          ),
        },
      };
    },
  };
}
