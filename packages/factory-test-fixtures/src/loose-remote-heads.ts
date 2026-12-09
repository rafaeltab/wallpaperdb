import { existsSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { commands } from '@wallpaperdb/factory-platform';
import { readLooseHead } from './protocol.js';

export function reuseLooseRemoteHeads(
  repository: string,
  origin: string | undefined,
  runCommand: typeof commands.run
): typeof commands.run {
  if (!origin) return runCommand;
  const directories = [origin, join(origin, 'refs'), join(origin, 'refs', 'heads')];
  const verified = new Map<string, { head: string; stdout: string }>();

  return async (...call) => {
    const [binary, args, cwd, signal, environment, input] = call;
    const [operation, option, remote, ref] = args;
    const branch = /^refs\/heads\/([BCD])$/.exec(ref)?.[1];
    if (
      binary !== 'git' ||
      cwd !== repository ||
      args.length !== 4 ||
      operation !== 'ls-remote' ||
      option !== '--heads' ||
      remote !== 'origin' ||
      !branch ||
      environment !== undefined ||
      input !== undefined ||
      signal?.aborted ||
      // The exact command writes to a pipe. GIT_PAGER cannot change its output.
      Object.keys(process.env).some((name) => name.startsWith('GIT_') && name !== 'GIT_PAGER')
    )
      return runCommand(...call);

    let head: string | undefined;
    try {
      if (
        directories.every((path) => lstatSync(path).isDirectory()) &&
        !existsSync(join(origin, 'packed-refs'))
      )
        head = readLooseHead(origin, branch);
    } catch {
      // Git resolves refs when the fixture path cannot be read directly.
    }
    const cached = verified.get(ref);
    if (head && cached?.head === head) return cached.stdout;
    verified.delete(ref);
    const stdout = await runCommand(...call);
    if (head && stdout === `${head}\t${ref}\n`) verified.set(ref, { head, stdout });
    return stdout;
  };
}
