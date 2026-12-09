import { Effect } from 'effect';
import type {
  PermissionObservations,
  PermissionState,
} from '@wallpaperdb/factory-capabilities/plan';
import { command } from '@wallpaperdb/factory-platform';

export function gitPermissionObservations(config: {
  project: string;
  base: string;
  branch: string;
}) {
  const branch = `refs/heads/${config.branch}`;
  const observe = (operation: 'git-fetch' | 'git-push', args: string[]) =>
    Effect.gen(function* () {
      const result = yield* Effect.promise(async (signal) => {
        try {
          await command(
            'git',
            args,
            config.project,
            AbortSignal.any([signal, AbortSignal.timeout(3000)]),
            { GIT_TERMINAL_PROMPT: '0' }
          );
          return { state: 'granted' } as const;
        } catch (error) {
          const stderr = error instanceof Error && 'stderr' in error ? error.stderr : undefined;
          if (
            typeof stderr === 'string' &&
            /write access to repository not granted|permission to [^\s]+ denied to|permission denied \(publickey\)|authentication failed for|could not read (?:username|password).*terminal prompts disabled/i.test(
              stderr
            )
          )
            return { state: 'missing' } as const;
          return {
            state: 'unverified',
            reason:
              error instanceof Error && error.name === 'AbortError'
                ? 'deadline-or-interruption'
                : 'git-command-failed',
          } as const;
        }
      });
      if (result.state === 'unverified')
        yield* Effect.logWarning('Git startup permission unverified', {
          operation,
          reason: result.reason,
        });
      return result.state;
    });
  // Dry-run opens the configured push URL with the actual Git credential but
  // sends no ref updates or objects. It cannot verify branch-specific rules.
  return Effect.all(
    {
      'git-fetch': observe('git-fetch', ['ls-remote', '--exit-code', 'origin', branch]),
      'git-push': observe('git-push', [
        'push',
        '--dry-run',
        '--no-verify',
        '--no-signed',
        '--no-recurse-submodules',
        'origin',
        `+${config.base}:${branch}`,
      ]),
    } satisfies Record<string, Effect.Effect<PermissionState>>,
    { concurrency: 'unbounded' }
  ).pipe(
    Effect.map((observed): PermissionObservations => observed),
    Effect.withSpan('factory.git.startup-permissions')
  );
}
