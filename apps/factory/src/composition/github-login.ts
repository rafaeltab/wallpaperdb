import { githubClient } from '@wallpaperdb/factory-adapter-github';
import { command } from '@wallpaperdb/factory-platform';
import { Effect } from 'effect';
import { z } from 'zod';
import { wallpaperdbGitHub } from './configuration.js';

type GitHubLogin =
  | { readonly kind: 'token'; readonly token: string }
  | { readonly kind: 'logged-out' }
  | { readonly kind: 'unavailable'; readonly reason: string };

const exited = z.object({ code: z.number() });
const interrupted = z.object({ killed: z.literal(true) });
const notStarted = z.object({ code: z.string() });

// Only the kind of failure is kept: the error carries the command's output, which may hold the token.
function failedLogin(error: unknown): GitHubLogin {
  if (exited.safeParse(error).success) return { kind: 'logged-out' };
  if (interrupted.safeParse(error).success) return { kind: 'unavailable', reason: 'timeout' };
  const start = notStarted.safeParse(error);
  return { kind: 'unavailable', reason: start.success ? start.data.code : 'unknown' };
}

async function githubLogin(project: string, signal: AbortSignal): Promise<GitHubLogin> {
  try {
    const token = (await command('gh', ['auth', 'token'], project, signal)).trim();
    return token ? { kind: 'token', token } : { kind: 'logged-out' };
  } catch (error) {
    return failedLogin(error);
  }
}

export const githubAccess = (project: string, baseUrl: string, signal: AbortSignal) =>
  Effect.gen(function* () {
    const login = yield* Effect.promise(() => githubLogin(project, signal));
    if (login.kind === 'token')
      return githubClient({ baseUrl, token: login.token }, wallpaperdbGitHub);
    if (login.kind === 'unavailable')
      yield* Effect.logWarning('GitHub login could not be read', { reason: login.reason });
    return login.kind;
  });
