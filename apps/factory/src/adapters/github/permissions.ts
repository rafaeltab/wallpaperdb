import { Effect } from 'effect';
import { z } from 'zod';
import type {
  PermissionObservations,
  PermissionState,
} from '@wallpaperdb/factory-capabilities/plan';
import type { GitHubProbedResponse, StartupPermissionProbe } from './requests.js';

type StartupRead = (
  probe: StartupPermissionProbe,
  signal: AbortSignal
) => Promise<GitHubProbedResponse>;
type Observation<A> =
  | { state: 'granted'; value: A }
  | { state: 'missing' }
  | { state: 'unverified'; reason: string };
const workflowRuns = z.object({
  workflow_runs: z.array(z.object({ id: z.number().int().positive() })),
});
const list = z.array(z.object({ number: z.number().int().positive() }));
const repositoryAccess = z.object({
  private: z.boolean(),
  permissions: z.object({ push: z.boolean() }),
});
const projectAccess = z
  .object({
    data: z.object({
      user: z.object({
        projectV2: z.object({
          viewerCanUpdate: z.boolean(),
          items: z.object({ totalCount: z.number().int().nonnegative() }),
        }),
      }),
    }),
  })
  .transform((value) => value.data.user.projectV2.viewerCanUpdate);
const requestFailure = z.object({
  failure: z.string().optional(),
  rateLimited: z.boolean(),
  diagnostics: z.array(z.string()),
  responses: z.array(
    z.object({
      status: z.number(),
      remaining: z.number().optional(),
      retryAfter: z.string().optional(),
    })
  ),
});

type FailedResponse = z.infer<typeof requestFailure>['responses'][number];

function isRateLimited(rateLimited: boolean, response: FailedResponse | undefined): boolean {
  if (rateLimited) return true;
  if (!response) return false;
  return response.status === 429 || Boolean(response.retryAfter) || response.remaining === 0;
}

function unavailable(error: unknown): Observation<never> {
  const result = requestFailure.safeParse(error instanceof Error ? error.cause : undefined);
  if (!result.success) return { state: 'unverified', reason: 'deadline-or-quota-unavailable' };
  const { failure, rateLimited, diagnostics, responses } = result.data;
  if (failure) return { state: 'unverified', reason: 'request-process-failed' };
  const response = responses.at(-1);
  if (isRateLimited(rateLimited, response)) return { state: 'unverified', reason: 'rate-limited' };
  const status = response?.status;
  if (
    status === 401 ||
    diagnostics.includes('authentication') ||
    diagnostics.includes('permissions')
  )
    return { state: 'missing' };
  if (status === 404) return { state: 'unverified', reason: 'target-unavailable' };
  const transport = ['dns', 'tls', 'connection', 'graphql-schema', 'graphql'].find((kind) =>
    diagnostics.includes(kind)
  );
  if (transport) return { state: 'unverified', reason: transport };
  return { state: 'unverified', reason: 'provider-request-failed' };
}

/** Use the same CLI credential, repository and project as Factory's operating requests.
 * Positive read evidence is independent of the ability to write. */
export function githubPermissionObservations(read: StartupRead) {
  return Effect.gen(function* () {
    const observe = <A>(
      probe: StartupPermissionProbe,
      schema: z.ZodType<A, z.ZodTypeDef, unknown>
    ) =>
      Effect.promise(
        async (
          signal
        ): Promise<Observation<{ data: A; scopes: GitHubProbedResponse['oauthScopes'] }>> => {
          let response: GitHubProbedResponse;
          try {
            response = await read(probe, AbortSignal.any([signal, AbortSignal.timeout(3000)]));
          } catch (error) {
            return unavailable(error);
          }
          const parsed = schema.safeParse(response.value);
          return parsed.success
            ? { state: 'granted', value: { data: parsed.data, scopes: response.oauthScopes } }
            : { state: 'unverified', reason: 'unexpected-provider-response' };
        }
      ).pipe(
        Effect.tap((result) =>
          result.state === 'unverified'
            ? Effect.logWarning('GitHub startup permission unverified', {
                probe,
                reason: result.reason,
              })
            : Effect.void
        )
      );
    const { pulls, issues, access, project, actions } = yield* Effect.all(
      {
        pulls: observe('pulls', list),
        issues: observe('issues', list),
        access: observe('repository', repositoryAccess),
        project: observe('project', projectAccess),
        actions: observe('actions', workflowRuns),
      },
      { concurrency: 'unbounded' }
    );

    const repositoryWrite = (readState: PermissionState): PermissionState => {
      if (readState === 'missing' || access.state === 'missing') return 'missing';
      if (access.state !== 'granted') return 'unverified';
      const { data, scopes } = access.value;
      if (!data.permissions.push) return 'missing';
      // The repository role alone cannot establish fine-grained token write grants.
      if (!scopes) return 'unverified';
      return scopes.repo || (!data.private && scopes.publicRepo) ? 'granted' : 'missing';
    };
    return {
      'actions-read': actions.state,
      'issues-read': issues.state,
      'issues-write': repositoryWrite(issues.state),
      'pull-requests-read': pulls.state,
      'pull-requests-write': repositoryWrite(pulls.state),
      'project-read': project.state,
      'project-write':
        project.state === 'granted'
          ? project.value.data && !(project.value.scopes && !project.value.scopes.project)
            ? 'granted'
            : 'missing'
          : project.state,
    } satisfies PermissionObservations;
  }).pipe(Effect.withSpan('factory.github.startup-permissions'));
}
