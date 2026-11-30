import { onTestFinished, vi } from 'vitest';
import * as platform from '../../src/platform/index.js';

export function reuseGitAncestry(repository: string) {
  const command = platform.command;
  const commitId = /^[0-9a-f]{40}$/;
  const ancestry = new Map<string, { stdout: string } | { error: Error }>();
  // Use only with a complete fixture graph that does not remove objects or use
  // replacement refs. Ancestry queries for the same immutable commits stay valid.
  const commandSpy = vi.spyOn(platform, 'command').mockImplementation(async (...call) => {
    const [binary, args, cwd, signal, environment, input] = call;
    const [operation, option, parent, child] = args;
    if (
      binary !== 'git' ||
      cwd !== repository ||
      environment !== undefined ||
      input !== undefined ||
      signal?.aborted ||
      args.length !== 4 ||
      operation !== 'merge-base' ||
      option !== '--is-ancestor' ||
      !commitId.test(parent) ||
      !commitId.test(child)
    )
      return command(...call);

    const key = `${parent}:${child}`;
    const cached = ancestry.get(key);
    if (cached) {
      if ('error' in cached) throw cached.error;
      return cached.stdout;
    }
    try {
      const stdout = await command(...call);
      ancestry.set(key, { stdout });
      return stdout;
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        error.code === 1 &&
        'stderr' in error &&
        error.stderr === ''
      )
        ancestry.set(key, { error });
      throw error;
    }
  });
  onTestFinished(() => {
    commandSpy.mockRestore();
  });
}
