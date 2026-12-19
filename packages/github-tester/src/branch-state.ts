import { createHash } from 'node:crypto';
import type { Commit, Ref } from '@wallpaperdb/github-sdk';
import type { NewCommit } from './contract.js';

export interface StoredCommit {
  readonly oid: string;
  readonly parents: readonly string[];
  readonly message: string;
  /** Login of the author. */
  readonly author: string;
  readonly at: string;
  /** GitHub made and signed the commit, as it does a repository's first commit and a merge. */
  readonly byGitHub: boolean;
  /** Paths of the files the commit adds, each with one line. */
  readonly files: readonly string[];
  /** Position in the order the commits were made. */
  readonly sequence: number;
}

export interface Comparison {
  readonly status: 'ahead' | 'behind' | 'identical' | 'diverged';
  readonly mergeBase: StoredCommit;
  /** The commits of the head the base does not have, oldest first. */
  readonly ahead: readonly StoredCommit[];
  readonly behindBy: number;
  /** Paths of the files the head added since the merge base. */
  readonly files: readonly string[];
}

export interface MergeCommit {
  readonly oid: string;
  readonly message: string;
  readonly author: string;
}

export interface BranchState {
  defaultBranch(): string;
  /** Points the default branch at `tip`, read as `advance` reads it, and makes it the default. */
  setDefault(name: string, tip: string): void;
  /** `null` when the repository has no such branch. */
  tip(name: string): string | null;
  /** Creates a branch the repository does not have with a commit on the default branch. */
  ensure(name: string): string;
  /** Adds a commit to the branch, or to a new branch started from the default branch. */
  push(name: string, commit: NewCommit): string;
  /**
   * Moves the branch to a commit the repository has. Any other commit id becomes a new commit on
   * top of the branch.
   */
  advance(name: string, oid: string): void;
  /**
   * Moves the branch to a commit the repository has. Any other commit id becomes a rewrite of the
   * branch's tip, with the same parents. `forced` tells whether the move left commits behind.
   */
  forceMove(
    name: string,
    oid: string
  ): { readonly before: string | null; readonly forced: boolean };
  /** Merges `head` into the branch with a commit GitHub makes. */
  merge(name: string, head: string, commit: MergeCommit): void;
  /** Runs `beforehand` once the branch is known to be deletable, then deletes it. */
  delete(name: string, beforehand?: () => void): void;
  /** `null` when the repository has no such branch. */
  ref(name: string): Ref | null;
  commit(oid: string): Commit;
  /** A branch name or the id of a commit the repository has; `null` for anything else. */
  resolve(revision: string): StoredCommit | null;
  at(revision: string): StoredCommit;
  stored(oid: string): StoredCommit;
  /** `null` when the two commits share no history. */
  compare(base: StoredCommit, head: StoredCommit): Comparison | null;
}

/** The commit a name stands for, so that a scenario names the same commit on every run. */
export function commitNamed(name: string): string {
  return createHash('sha1').update(name).digest('hex');
}

const initialTip = '0000000000000000000000000000000000000001';
const initialBranch = 'main';

function statusOf(aheadBy: number, behindBy: number): Comparison['status'] {
  if (aheadBy === 0) return behindBy === 0 ? 'identical' : 'behind';
  return behindBy === 0 ? 'ahead' : 'diverged';
}

export function createBranchState(
  owner: string,
  repository: string,
  now: () => string
): BranchState {
  const path = `/${owner}/${repository}`;
  const commits = new Map<string, StoredCommit>();
  const tips = new Map<string, string>();
  let defaultBranch = initialBranch;

  function stored(oid: string): StoredCommit {
    const found = commits.get(oid);
    if (!found) throw new RangeError(`The simulated repository has no commit ${oid}.`);
    return found;
  }

  function make(oid: string, parents: readonly string[], described: NewCommit = {}): string {
    if (commits.has(oid)) return oid;
    const {
      message = `Commit ${oid.slice(0, 7)}`,
      author = owner,
      files = [`${oid.slice(0, 7)}.md`],
    } = described;
    commits.set(oid, {
      oid,
      parents,
      message,
      author,
      at: now(),
      byGitHub: false,
      files: [...files],
      sequence: commits.size,
    });
    return oid;
  }

  function existingTip(name: string): string {
    const tip = tips.get(name);
    if (tip === undefined) throw new RangeError(`The simulated repository has no branch ${name}.`);
    return tip;
  }

  /** The tip a new commit on the branch builds on. */
  const startOf = (name: string) => tips.get(name) ?? existingTip(defaultBranch);

  function ancestors(oid: string): Set<string> {
    const seen = new Set<string>();
    const pending = [oid];
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      if (seen.has(next)) continue;
      seen.add(next);
      pending.push(...stored(next).parents);
    }
    return seen;
  }

  function compare(base: StoredCommit, head: StoredCommit): Comparison | null {
    const [fromBase, fromHead] = [ancestors(base.oid), ancestors(head.oid)];
    const bySequence = (oids: Iterable<string>) =>
      [...oids].map(stored).sort((left, right) => left.sequence - right.sequence);
    const shared = bySequence([...fromHead].filter((oid) => fromBase.has(oid)));
    const mergeBase = shared.at(-1);
    if (!mergeBase) return null;
    const ahead = bySequence([...fromHead].filter((oid) => !fromBase.has(oid)));
    const behindBy = [...fromBase].filter((oid) => !fromHead.has(oid)).length;
    const added = ahead.filter(({ parents }) => parents.length < 2).flatMap(({ files }) => files);
    return {
      status: statusOf(ahead.length, behindBy),
      mergeBase,
      ahead,
      behindBy,
      files: [...new Set(added)],
    };
  }

  function commit(oid: string): Commit {
    return {
      abbreviatedOid: oid.slice(0, 7),
      commitResourcePath: `${path}/commit/${oid}`,
      commitUrl: `https://github.com${path}/commit/${oid}`,
      id: `C_${oid}`,
      oid,
    };
  }

  commits.set(initialTip, {
    oid: initialTip,
    parents: [],
    message: 'Initial commit',
    author: owner,
    at: now(),
    byGitHub: true,
    files: ['README.md'],
    sequence: 0,
  });
  tips.set(initialBranch, initialTip);

  function resolve(revision: string): StoredCommit | null {
    return commits.get(tips.get(revision) ?? revision) ?? null;
  }

  const advance = (name: string, oid: string) => {
    tips.set(name, commits.has(oid) ? oid : make(oid, [startOf(name)]));
  };

  return {
    defaultBranch: () => defaultBranch,
    setDefault(name, tip) {
      advance(name, tip);
      defaultBranch = name;
    },
    tip: (name) => tips.get(name) ?? null,
    ensure(name) {
      const known = tips.get(name);
      if (known !== undefined) return known;
      const tip = make(commitNamed(`branch ${name}`), [startOf(name)]);
      tips.set(name, tip);
      return tip;
    },
    push(name, described) {
      const parent = startOf(name);
      const oid = make(commitNamed(`commit ${commits.size} on ${name}`), [parent], described);
      tips.set(name, oid);
      return oid;
    },
    advance,
    forceMove(name, oid) {
      const before = tips.get(name) ?? null;
      const rewritten = before === null ? [startOf(name)] : stored(before).parents;
      const after = commits.has(oid) ? oid : make(oid, rewritten);
      tips.set(name, after);
      return { before, forced: before !== null && !ancestors(after).has(before) };
    },
    merge(name, head, { oid, message, author }) {
      if (commits.has(oid)) {
        throw new RangeError(`The simulated repository already has commit ${oid}.`);
      }
      const base = existingTip(name);
      const files = compare(stored(base), stored(head))?.files ?? [];
      commits.set(oid, {
        oid,
        parents: [base, head],
        message,
        author,
        at: now(),
        byGitHub: true,
        files,
        sequence: commits.size,
      });
      tips.set(name, oid);
    },
    delete(name, beforehand = () => {}) {
      existingTip(name);
      if (name === defaultBranch) {
        throw new RangeError(`The default branch ${name} cannot be deleted.`);
      }
      beforehand();
      tips.delete(name);
    },
    ref(name) {
      const tip = tips.get(name);
      if (tip === undefined) return null;
      return {
        id: `REF_${name}`,
        name,
        prefix: 'refs/heads/',
        target: { __typename: 'Commit', ...commit(tip) },
      };
    },
    commit,
    resolve,
    at(revision) {
      const commit = resolve(revision);
      if (commit) return commit;
      throw new RangeError(`The simulated repository has no branch or commit ${revision}.`);
    },
    stored,
    compare,
  };
}
