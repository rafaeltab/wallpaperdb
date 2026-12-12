import { command } from '@wallpaperdb/factory-platform';

export async function githubToken(
  project: string,
  signal: AbortSignal
): Promise<string | undefined> {
  try {
    return (await command('gh', ['auth', 'token'], project, signal)).trim() || undefined;
  } catch {
    // The failure is dropped whole: it carries the command's output, which may hold the token.
    return undefined;
  }
}
