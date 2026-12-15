import { command } from '@wallpaperdb/factory-platform';
import { z } from 'zod';

export type GitHubLogin =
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

export async function githubLogin(project: string, signal: AbortSignal): Promise<GitHubLogin> {
  try {
    const token = (await command('gh', ['auth', 'token'], project, signal)).trim();
    return token ? { kind: 'token', token } : { kind: 'logged-out' };
  } catch (error) {
    return failedLogin(error);
  }
}
