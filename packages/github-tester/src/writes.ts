import type { CommitComparison, PullRequest } from '@wallpaperdb/github-sdk';
import type { BranchState } from './branch-state.js';
import type { SimulatedStack, WriteRejection, Written } from './contract.js';
import type { PullRequestState } from './pull-request-state.js';
import type { StackState } from './stack-state.js';

export interface Writes {
  changePullRequestBase(number: number, base: string): Written<PullRequest>;
  createStack(pullRequests: readonly number[]): Written<SimulatedStack>;
  addPullRequestsToStack(stack: number, pullRequests: readonly number[]): Written<SimulatedStack>;
}

export interface WrittenState {
  readonly pullRequests: PullRequestState;
  readonly branches: BranchState;
  readonly stacks: StackState;
  comparison(base: string, head: string): CommitComparison | null;
}

const notFound: WriteRejection = { status: 404, message: 'Not Found', errors: [] };

const unprocessable = (message: string): WriteRejection => ({ status: 422, message, errors: [] });

function invalidBase(message: string): WriteRejection {
  return {
    status: 422,
    message: 'Validation Failed',
    errors: [{ resource: 'PullRequest', field: 'base', code: 'invalid', message, value: null }],
  };
}

function missingPullRequests(numbers: readonly number[]): WriteRejection {
  return {
    status: 422,
    message: 'Validation Failed',
    errors: [
      { resource: 'Stack', field: 'pull_requests', code: 'missing', message: null, value: numbers },
    ],
  };
}

function tooFew(needed: number, supplied: number): WriteRejection {
  return unprocessable(
    `Invalid request.\n\nInvalid property /pull_requests: ${needed} ${needed === 1 ? 'item' : 'items'} required; only ${supplied} ${supplied === 1 ? 'was' : 'were'} supplied.`
  );
}

/** How GitHub names the pull requests a write of a stack cannot take, with what it says of them. */
function named(numbers: readonly number[], one: string, several: string): string {
  const list = numbers.map((number) => `#${number}`).join(', ');
  return numbers.length === 1 ? `Pull request ${list} ${one}` : `Pull requests ${list} ${several}`;
}

export function createWrites({ pullRequests, branches, stacks, comparison }: WrittenState): Writes {
  function baseRefusal({ number, state, headRefName }: PullRequest, base: string): string | null {
    if (state !== 'OPEN') return 'Cannot change the base branch of a closed pull request.';
    if (stacks.holding(number).length > 0) {
      return 'Cannot change the base branch because the pull request is part of a stack.';
    }
    if (branches.tip(base) === null) return `Proposed base branch '${base}' was not found`;
    if (comparison(base, headRefName)?.ahead_by === 0) {
      return `There are no new commits between base branch '${base}' and head branch '${headRefName}'`;
    }
    return null;
  }

  /**
   * Why GitHub does not put the pull requests on top of `below`, the branch the stack reaches so
   * far, or `null` when it does. A stack that is only starting takes any base for its bottom.
   */
  function stackRefusal(numbers: readonly number[], below: string | null): WriteRejection | null {
    const missing = numbers.filter((number) => pullRequests.read(number) === null);
    if (missing.length > 0) return missingPullRequests(missing);
    const added = numbers.flatMap((number) => pullRequests.read(number) ?? []);
    const closed = added.filter(({ state }) => state !== 'OPEN').map(({ number }) => number);
    if (closed.length > 0) return unprocessable(named(closed, 'is closed', 'are closed'));
    const stacked = numbers.filter((number) => stacks.holding(number).length > 0);
    if (stacked.length > 0) {
      return unprocessable(
        named(stacked, 'is already part of a stack', 'are already part of a stack')
      );
    }
    const chained = added.every(({ baseRefName }, index) => {
      const under = index === 0 ? below : added[index - 1].headRefName;
      return under === null || baseRefName === under;
    });
    return chained
      ? null
      : unprocessable(
          "Pull requests must form a stack, where each PR's base ref is the previous PR's head ref"
        );
  }

  function stack(number: number): SimulatedStack {
    const read = stacks.read(number);
    if (!read) throw new RangeError(`The simulated repository has no stack #${number}.`);
    return read;
  }

  return {
    changePullRequestBase(number, base) {
      const pullRequest = pullRequests.read(number);
      if (!pullRequest) return { rejection: notFound };
      const refusal = baseRefusal(pullRequest, base);
      if (refusal !== null) return { rejection: invalidBase(refusal) };
      return { value: pullRequests.retarget(number, base) };
    },
    createStack(numbers) {
      if (numbers.length < 2) return { rejection: tooFew(2, numbers.length) };
      const rejection = stackRefusal(numbers, null);
      return rejection ? { rejection } : { value: stack(stacks.create(numbers)) };
    },
    addPullRequestsToStack(number, numbers) {
      if (numbers.length < 1) return { rejection: tooFew(1, numbers.length) };
      const extended = stacks.read(number);
      if (!extended) return { rejection: notFound };
      const rejection = stackRefusal(numbers, extended.pullRequests.at(-1)?.headRefName ?? null);
      if (rejection) return { rejection };
      stacks.add(number, numbers);
      return { value: stack(number) };
    },
  };
}
