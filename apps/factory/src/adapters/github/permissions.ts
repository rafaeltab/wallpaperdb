import { Effect } from 'effect';
import { z } from 'zod';
import type { PermissionObservations, PermissionState } from '../../capabilities/plan/index.js';
import type { GitHubProbedResponse } from './requests.js';

type StartupRead = (args: readonly string[], signal: AbortSignal) => Promise<GitHubProbedResponse>;
type Observation<A> = { state: 'granted'; value: A } | { state: 'missing' | 'unverified' };
const repository = 'repos/rafaeltab/wallpaperdb';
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

function denied(error: unknown) {
  const result = requestFailure.safeParse(error instanceof Error ? error.cause : undefined);
  if (!result.success) return false;
  const { failure, rateLimited, diagnostics, responses } = result.data;
  if (failure || rateLimited) return false;
  const response = responses.at(-1);
  if (response?.status === 429 || response?.retryAfter || response?.remaining === 0) return false;
  return (
    response?.status === 401 ||
    diagnostics.includes('authentication') ||
    diagnostics.includes('permissions')
  );
}

/** Use the same CLI credential, repository and project as Factory's operating requests.
 * Positive read evidence is independent of the ability to write. */
export function githubPermissionObservations(read: StartupRead) {
  return Effect.gen(function* () {
    const observe = <A>(args: readonly string[], schema: z.ZodType<A, z.ZodTypeDef, unknown>) =>
      Effect.promise(
        async (
          signal
        ): Promise<Observation<{ data: A; scopes: GitHubProbedResponse['oauthScopes'] }>> => {
          let response: GitHubProbedResponse;
          try {
            response = await read(args, AbortSignal.any([signal, AbortSignal.timeout(3000)]));
          } catch (error) {
            return { state: denied(error) ? 'missing' : 'unverified' };
          }
          const parsed = schema.safeParse(response.value);
          return parsed.success
            ? { state: 'granted', value: { data: parsed.data, scopes: response.oauthScopes } }
            : { state: 'unverified' };
        }
      );
    const { pulls, issues, access, project } = yield* Effect.all(
      {
        pulls: observe(['api', repository + '/pulls?per_page=1'], list),
        issues: observe(['api', repository + '/issues?per_page=1'], list),
        access: observe(['api', repository], repositoryAccess),
        project: observe(
          [
            'api',
            'graphql',
            '-f',
            'query=query FactoryStartupProject { user(login: "rafaeltab") { projectV2(number: 7) { viewerCanUpdate items(first: 1) { totalCount } } } }',
          ],
          projectAccess
        ),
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
