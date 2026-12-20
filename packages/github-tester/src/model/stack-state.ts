import type { NewStack, SimulatedStack } from '../contract.js';
import type { PullRequestState } from './pull-request-state.js';

export interface StackState {
  create(pullRequests: readonly number[], stack?: NewStack): number;
  add(stack: number, pullRequests: readonly number[]): void;
  dissolve(stack: number): void;
  read(stack: number): SimulatedStack | null;
  holding(pullRequest: number): readonly SimulatedStack[];
}

export interface StackSurroundings {
  readonly pullRequests: PullRequestState;
  /**
   * Issues, pull requests and stacks share their numbers. Gives the next one unless one is wanted.
   */
  takeNumber(wanted?: number): number;
}

interface StoredStack {
  readonly number: number;
  readonly createdAt: string;
  members: readonly number[];
}

export function createStackState(
  now: () => string,
  { pullRequests, takeNumber }: StackSurroundings
): StackState {
  const stacks = new Map<number, StoredStack>();

  function existing(number: number): StoredStack {
    const stack = stacks.get(number);
    if (!stack) throw new RangeError(`The simulated repository has no stack #${number}.`);
    return stack;
  }

  function known(numbers: readonly number[]): readonly number[] {
    const unknown = numbers.find((number) => pullRequests.read(number) === null);
    if (unknown === undefined) return [...numbers];
    throw new RangeError(`The simulated repository has no pull request #${unknown}.`);
  }

  function view({ number, createdAt, members }: StoredStack): SimulatedStack {
    return {
      number,
      createdAt,
      pullRequests: members.flatMap((member) => pullRequests.read(member) ?? []),
    };
  }

  return {
    create(members, { number: wanted } = {}) {
      if (members.length === 0) throw new RangeError('A stack holds at least one pull request.');
      const stack = { members: known(members), number: takeNumber(wanted), createdAt: now() };
      stacks.set(stack.number, stack);
      return stack.number;
    },
    add(number, added) {
      const stack = existing(number);
      stack.members = [...stack.members, ...known(added)];
    },
    dissolve: (number) => void stacks.delete(existing(number).number),
    read(number) {
      const stack = stacks.get(number);
      return stack ? view(stack) : null;
    },
    holding: (pullRequest) =>
      [...stacks.values()]
        .filter(({ members }) => members.includes(pullRequest))
        .sort((left, right) => right.number - left.number)
        .map(view),
  };
}
