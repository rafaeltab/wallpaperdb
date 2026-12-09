import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Data, Effect } from 'effect';
import { Unavailable } from '@wallpaperdb/factory-capabilities/job';
import { validBranchName, type RebaseSource } from '@wallpaperdb/factory-capabilities/rebase';
import { command } from '@wallpaperdb/factory-platform';

class GitRebaseError extends Data.TaggedError('GitRebaseError')<{
  readonly message: string;
}> {}

const sha = /^[a-f0-9]{40}$/;
const status = (cause: unknown, code: number) =>
  cause instanceof Error && 'code' in cause && cause.code === code;

function branchRef(branch: string) {
  if (!validBranchName(branch)) throw new GitRebaseError({ message: 'Invalid branch' });
  return `refs/heads/${branch}`;
}

export function gitRebaseSource(project: string): RebaseSource {
  const operation = <A>(name: string, run: (signal: AbortSignal) => Promise<A>) =>
    Effect.callback<A, Unavailable>((resume, signal) => {
      const running = run(signal);
      void running.then(
        (result) => resume(Effect.succeed(result)),
        (cause) => resume(Effect.fail(new Unavailable({ operation: name, cause })))
      );
      // Keep the cycle owned until the aborted command and any worktree cleanup settle.
      return Effect.promise(() =>
        running.then(
          () => undefined,
          () => undefined
        )
      );
    }).pipe(Effect.withSpan(`factory.git.${name}`));
  const git = (args: string[], signal?: AbortSignal, cwd = project) =>
    command('git', args, cwd, signal, { GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' });
  const retain = (head: string, signal: AbortSignal) => {
    if (!sha.test(head)) throw new GitRebaseError({ message: 'Invalid retained SHA' });
    return git(['update-ref', `refs/factory/managed-rebases/${head}`, head], signal);
  };
  const fetch = async (head: string, signal: AbortSignal) => {
    if (!sha.test(head)) throw new GitRebaseError({ message: 'Invalid commit identity' });
    try {
      await git(['cat-file', '-e', `${head}^{commit}`], signal);
    } catch (cause) {
      if (!status(cause, 128)) throw cause;
      await git(['fetch', '--no-write-fetch-head', '--no-tags', 'origin', head], signal);
    }
  };
  return {
    remoteHead: (branch) =>
      operation('observe-rebase-branch', async (signal) => {
        const name = branchRef(branch);
        await git(['check-ref-format', name], signal);
        const output = await git(['ls-remote', '--refs', 'origin', name], signal);
        let head: string | undefined;
        for (const line of output.split('\n')) {
          if (!line) continue;
          const [commit, observed, extra] = line.split('\t');
          if (!sha.test(commit) || !observed || extra !== undefined)
            throw new GitRebaseError({ message: 'Unexpected branch record' });
          if (observed !== name) continue;
          if (head) throw new GitRebaseError({ message: 'Duplicate branch record' });
          head = commit;
        }
        return head;
      }),
    boundary: (topic, oldBaseHeads) =>
      operation('pin-rebase-boundary', async (signal) => {
        await fetch(topic, signal);
        const candidates = new Set<string>();
        for (const head of new Set(oldBaseHeads)) {
          await fetch(head, signal);
          for (const boundary of await mergeBases(topic, head, signal)) candidates.add(boundary);
        }
        let best: string | undefined;
        for (const candidate of candidates) {
          if (!best || (await isAncestor(best, candidate, signal))) best = candidate;
        }
        if (!best) return undefined;
        for (const candidate of candidates) {
          if (!(await isAncestor(candidate, best, signal))) return undefined;
        }
        return best;
      }),
    replay: ({ expectedHead, boundary, onto }) =>
      operation('replay-topic', async (signal) => {
        await fetch(expectedHead, signal);
        await fetch(boundary, signal);
        await fetch(onto, signal);
        if (!(await isAncestor(boundary, expectedHead, signal)))
          throw new GitRebaseError({ message: 'Replay boundary is outside the topic history' });
        const merges = await git(
          ['rev-list', '--max-count=1', '--merges', `${boundary}..${expectedHead}`],
          signal
        );
        // Git's merge recreation can discard changes authored only in a merge.
        if (merges.trim()) return { kind: 'unsupported-history' };
        const directory = await mkdtemp(join(tmpdir(), 'factory-managed-rebase-'));
        const worktree = join(directory, 'topic');
        try {
          await git(['worktree', 'add', '--detach', worktree, expectedHead], signal);
          try {
            await git(
              [
                '-c',
                'rerere.enabled=false',
                '-c',
                'rebase.updateRefs=false',
                '-c',
                'rebase.autoStash=false',
                'rebase',
                '--no-rebase-merges',
                '--onto',
                onto,
                boundary,
              ],
              signal,
              worktree
            );
          } catch (cause) {
            if (signal.aborted || !(await git(['ls-files', '-u'], signal, worktree)).trim())
              throw cause;
            await git(['rebase', '--abort'], signal, worktree);
            await retain(expectedHead, signal);
            await retain(onto, signal);
            return { kind: 'conflict' };
          }
          const head = (await git(['rev-parse', 'HEAD'], signal, worktree)).trim();
          // The checkpoint may outlive this worktree and a later rebase may need its old head.
          await retain(expectedHead, signal);
          await retain(head, signal);
          return { kind: 'replayed', head };
        } finally {
          await removeWorktree(directory, worktree);
        }
      }),
    retainResolution: ({ expectedHead, boundary, onto }, head) =>
      operation('retain-resolved-rebase', async (signal) => {
        if (![head, boundary, onto, expectedHead].every((value) => sha.test(value)))
          throw new GitRebaseError({ message: 'Invalid resolution comparison SHA' });
        if (head === expectedHead || !(await isAncestor(onto, head, signal))) return false;
        if (!(await isAncestor(boundary, onto, signal))) {
          for (const shared of await mergeBases(head, boundary, signal))
            if (!(await isAncestor(shared, onto, signal))) return false;
        }
        await retain(head, signal);
        return true;
      }).pipe(Effect.tapError((error) => Effect.logError(error))),
    publish: (branch, expected, head, classification) =>
      operation('publish-rebase-head', async (signal) => {
        if (!sha.test(expected) || !sha.test(head))
          throw new GitRebaseError({ message: 'Invalid publication SHA' });
        const name = branchRef(branch);
        try {
          await git(
            [
              'push',
              '--porcelain',
              '--no-follow-tags',
              '--no-recurse-submodules',
              ...(classification ? [] : ['--no-verify']),
              `--force-with-lease=${name}:${expected}`,
              'origin',
              `${head}:${name}`,
            ],
            signal
          );
          return 'published';
        } catch (cause) {
          if (
            cause instanceof Error &&
            'stdout' in cause &&
            typeof cause.stdout === 'string' &&
            cause.stdout
              .split('\n')
              .some((line) => line.startsWith('!\t') && line.endsWith('(stale info)'))
          )
            return 'lease-rejected';
          throw cause;
        }
      }).pipe(Effect.tapError((error) => Effect.logError(error))),
  };
  async function removeWorktree(directory: string, worktree: string) {
    try {
      await git(['worktree', 'remove', '--force', worktree]);
    } catch (cause) {
      if (!status(cause, 128)) throw cause;
      const registered = await git(['worktree', 'list', '--porcelain']);
      if (registered.split('\n').includes(`worktree ${worktree}`)) throw cause;
    }
    await rm(directory, { recursive: true, force: true });
  }
  async function mergeBases(first: string, second: string, signal: AbortSignal) {
    try {
      return (await git(['merge-base', '--all', first, second], signal)).trim().split('\n');
    } catch (cause) {
      if (status(cause, 1)) return [];
      throw cause;
    }
  }
  async function isAncestor(parent: string, child: string, signal: AbortSignal) {
    if (parent === child) return true;
    try {
      await git(['merge-base', '--is-ancestor', parent, child], signal);
      return true;
    } catch (cause) {
      if (status(cause, 1)) return false;
      throw cause;
    }
  }
}
