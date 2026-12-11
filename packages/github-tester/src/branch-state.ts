import { createHash } from 'node:crypto';
import type { Commit, Ref } from '@wallpaperdb/github-sdk';

/** The branches of the repository and the commit each points at. */
export interface BranchState {
  /** `null` when the repository has no such branch. */
  tip(name: string): string | null;
  /** Creates the branch at the commit, or moves it there. */
  set(name: string, tip: string): void;
  /** The tip of the branch, which is created at a commit of its own when the repository has none. */
  ensure(name: string): string;
  delete(name: string): void;
  /** `null` when the repository has no such branch. */
  ref(name: string): Ref | null;
  commit(oid: string): Commit;
}

/** The commit a name stands for, so that a scenario names the same commit on every run. */
export function commitNamed(name: string): string {
  return createHash('sha1').update(name).digest('hex');
}

export function createBranchState(owner: string, repository: string): BranchState {
  const path = `/${owner}/${repository}`;
  const tips = new Map<string, string>();

  function commit(oid: string): Commit {
    return {
      abbreviatedOid: oid.slice(0, 7),
      commitResourcePath: `${path}/commit/${oid}`,
      commitUrl: `https://github.com${path}/commit/${oid}`,
      id: `C_${oid}`,
      oid,
    };
  }

  return {
    tip: (name) => tips.get(name) ?? null,
    set(name, tip) {
      tips.set(name, tip);
    },
    ensure(name) {
      const known = tips.get(name);
      if (known !== undefined) return known;
      const tip = commitNamed(`branch ${name}`);
      tips.set(name, tip);
      return tip;
    },
    delete(name) {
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
  };
}
