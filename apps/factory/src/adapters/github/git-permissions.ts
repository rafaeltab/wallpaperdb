import { Effect } from 'effect';
import type { PermissionObservations, PermissionState } from '../../capabilities/plan/index.js';
import { command } from '../../platform/index.js';

export function gitPermissionObservations(config: {
  project: string;
  base: string;
  branch: string;
}) {
  const branch = 'refs/heads/' + config.branch;
  const observe = (args: string[]) =>
    Effect.promise(async (signal): Promise<PermissionState> => {
      try {
        await command(
          'git',
          args,
          config.project,
          AbortSignal.any([signal, AbortSignal.timeout(3000)]),
          { GIT_TERMINAL_PROMPT: '0' }
        );
        return 'granted';
      } catch (error) {
        const stderr = error instanceof Error && 'stderr' in error ? error.stderr : undefined;
        return typeof stderr === 'string' &&
          /write access to repository not granted|permission to [^\s]+ denied to|permission denied \(publickey\)|authentication failed for/i.test(
            stderr
          )
          ? 'missing'
          : 'unverified';
      }
    });
  // Dry-run opens the configured push URL with the actual Git credential but
  // sends no ref updates or objects. It cannot verify branch-specific rules.
  return Effect.all(
    {
      'git-fetch': observe(['ls-remote', '--exit-code', 'origin', branch]),
      'git-push': observe([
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
