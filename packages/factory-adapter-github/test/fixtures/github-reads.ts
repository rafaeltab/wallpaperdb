import type {
  GitHub,
  GitHubFailure,
  Issue,
  ItemRead,
  ProjectIndex,
  SelectedPullRequest,
} from '@wallpaperdb/github-sdk';
import { type GitHubTester, sdkDriver } from '@wallpaperdb/github-tester';
import { type protocol, simulatedGitHub } from '@wallpaperdb/factory-test-fixtures';
import type { SdkSend } from '../../src/index.js';

export type Host = Awaited<ReturnType<typeof protocol>>;

/** Sends each call to GitHub at once, without a budget. */
export function sendTo(github: GitHub): SdkSend {
  return (name, call, { signal } = {}) => call(github[name], { signal });
}

/** Reads the host's simulated GitHub through the SDK and what is left through its `gh`. */
export const readsOf = ({ github, readGitHub }: Host) => ({
  read: readGitHub,
  send: sendTo(github.github),
});

/** Reads GitHub through the SDK only. */
export const sdkReadsOf = (github: GitHub) => ({
  read: (args: string[]) => Promise.reject(new Error(`Unexpected gh request ${args.join(' ')}`)),
  send: sendTo(github),
});

/** A simulated GitHub of this project, whose clock moves only when a scenario advances it. */
export async function withSimulatedGitHub(
  now: string,
  work: (github: GitHubTester) => Promise<void>
) {
  const github = await simulatedGitHub({ driver: sdkDriver(), now: Date.parse(now) });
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
type Change<Item> = { readonly failure: GitHubFailure } | { readonly fields: Partial<Item> };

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

export interface Interception {
  /** Runs before GitHub receives a batched read. */
  beforeSelection?(selected: Selected): Promise<void> | void;
  /** Runs once GitHub answered a batched read, before the answer is passed on. */
  afterSelection?(selected: Selected): Promise<void> | void;
  /** What GitHub answers differently about one issue of a batched read. */
  issue?(number: number): Change<Issue> | undefined;
  pullRequest?(number: number): Change<SelectedPullRequest> | undefined;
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
