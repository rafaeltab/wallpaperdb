import { Effect } from 'effect';
import type {
  PermissionObservations,
  PermissionState,
} from '@wallpaperdb/factory-capabilities/plan';
import type { GitHubFailure, GitHubResult, Repository } from '@wallpaperdb/github-sdk';
import type { Refused } from './request-dispatch.js';
import type { SdkCall, SdkOperation } from './sdk-requests.js';

type StartupRead = <Name extends SdkOperation, Value>(
  name: Name,
  call: SdkCall<Name, Value>,
  signal: AbortSignal
) => Promise<GitHubResult<Value>>;
type Scopes = GitHubResult<unknown>['scopes'];
type Observation<A> =
  | { state: 'granted'; value: A; scopes: Scopes }
  | { state: 'missing' }
  | { state: 'unverified'; reason: string };

const pushRoles: ReadonlySet<Repository['viewerPermission']> = new Set([
  'ADMIN',
  'MAINTAIN',
  'WRITE',
]);
const graphqlDenials: ReadonlySet<string | null> = new Set(['FORBIDDEN', 'INSUFFICIENT_SCOPES']);
const unverifiedReasons: Partial<Record<GitHubFailure['kind'], string>> = {
  unavailable: 'connection',
  timeout: 'request-process-failed',
  cancelled: 'request-process-failed',
  'not-found': 'target-unavailable',
  'graphql-errors': 'graphql',
  'incomplete-read': 'unexpected-provider-response',
  'malformed-response': 'unexpected-provider-response',
};

function isRateLimited({ failure, quota }: Refused): boolean {
  return (
    failure.kind === 'secondary-rate-limit' ||
    failure.kind === 'primary-quota-exhausted' ||
    quota.retryAfterSeconds !== null ||
    quota.remaining === 0
  );
}

function isDenied(failure: GitHubFailure): boolean {
  if (failure.kind === 'authentication' || failure.kind === 'permission') return true;
  return (
    failure.kind === 'graphql-errors' && failure.errors.some(({ type }) => graphqlDenials.has(type))
  );
}

function refusal(refused: Refused): Observation<never> {
  if (isRateLimited(refused)) return { state: 'unverified', reason: 'rate-limited' };
  if (isDenied(refused.failure)) return { state: 'missing' };
  const reason = unverifiedReasons[refused.failure.kind] ?? 'provider-request-failed';
  return { state: 'unverified', reason };
}

function reported(scopes: Scopes): readonly string[] | undefined {
  return scopes?.length ? scopes : undefined;
}

/** Use the same login, repository and project as Factory's operating requests.
 * Positive read evidence is independent of the ability to write. */
export function githubPermissionObservations(read: StartupRead) {
  return Effect.gen(function* () {
    const observe = <Name extends SdkOperation, Value>(name: Name, call: SdkCall<Name, Value>) =>
      Effect.promise(async (signal): Promise<Observation<Value>> => {
        let result: GitHubResult<Value>;
        try {
          result = await read(name, call, AbortSignal.any([signal, AbortSignal.timeout(3000)]));
        } catch {
          return { state: 'unverified', reason: 'deadline-or-quota-unavailable' };
        }
        return result.ok
          ? { state: 'granted', value: result.value, scopes: result.scopes }
          : refusal(result);
      }).pipe(
        Effect.tap((result) =>
          result.state === 'unverified'
            ? Effect.logWarning('GitHub startup permission unverified', {
                probe: name,
                reason: result.reason,
              })
            : Effect.void
        )
      );
    const { pulls, issues, access, project, actions } = yield* Effect.all(
      {
        pulls: observe('listPullRequests', (list, options) => list({ ...options, limit: 1 })),
        issues: observe('listIssues', (list, options) => list({ ...options, limit: 1 })),
        access: observe('readRepository', (repository, options) => repository(options)),
        project: observe('readProject', (project, options) => project(options)),
        actions: observe('listWorkflowRuns', (list, options) => list({ ...options, limit: 1 })),
      },
      { concurrency: 'unbounded' }
    );

    const repositoryWrite = (readState: PermissionState): PermissionState => {
      if (readState === 'missing' || access.state === 'missing') return 'missing';
      if (access.state !== 'granted') return 'unverified';
      if (!pushRoles.has(access.value.viewerPermission)) return 'missing';
      // The repository role alone cannot establish fine-grained token write grants.
      const scopes = reported(access.scopes);
      if (!scopes) return 'unverified';
      return scopes.includes('repo') || (!access.value.isPrivate && scopes.includes('public_repo'))
        ? 'granted'
        : 'missing';
    };
    const projectWrite = (): PermissionState => {
      if (project.state !== 'granted') return project.state;
      const scopes = reported(project.scopes);
      return project.value.viewerCanUpdate && (!scopes || scopes.includes('project'))
        ? 'granted'
        : 'missing';
    };
    return {
      'actions-read': actions.state,
      'issues-read': issues.state,
      'issues-write': repositoryWrite(issues.state),
      'pull-requests-read': pulls.state,
      'pull-requests-write': repositoryWrite(pulls.state),
      'project-read': project.state,
      'project-write': projectWrite(),
    } satisfies PermissionObservations;
  }).pipe(Effect.withSpan('factory.github.startup-permissions'));
}
