import { writeFile } from 'node:fs/promises';
import { inspect } from 'node:util';
import { expect, it, vi } from 'vitest';
import { githubRequests } from '../src/index.js';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures';
import { withGithub } from './fixtures/github-budget.js';

it.each([
  {
    args: ['issue', 'create'],
    error: 'Unsupported budgeted GitHub operation',
    discovery: [],
  },
  {
    args: ['issue', 'view', '577', '--json', 'unsupported'],
    error: 'Unaccounted GitHub CLI selection',
    discovery: [],
  },
  {
    args: ['api', 'graphql'],
    error: 'Explicit GraphQL query required',
    discovery: ['readRateLimit'],
  },
  {
    args: ['api', 'graphql', '-f', 'query=mutation { viewer { login } }'],
    error: 'Unsupported GraphQL quota selection',
    discovery: ['readRateLimit'],
  },
  {
    args: ['api', 'graphql', '-f', 'query=query { factoryRateLimit: viewer { login } }'],
    error: 'Unsupported GraphQL quota selection',
    discovery: ['readRateLimit'],
  },
])(
  'preserves provider call order when rejecting $args',
  drivenAdapterIntegrationTests,
  async ({ args, error, discovery }) =>
    withGithub(async (host, stop) => {
      await writeFile(`${host.directory}/calls.jsonl`, '');
      const requests = githubRequests({
        project: host.repository,
        github: host.github.github,
        directory: `${host.directory}/state`,
        signal: stop.signal,
      });

      await expect(requests(args)).rejects.toThrow(error);
      expect((await host.calls()).filter((call) => call.binary === 'gh')).toEqual([]);
      expect(host.github.requests().map(({ operation }) => operation)).toEqual(discovery);
    })
);

it.each([
  {
    stderr: '',
    errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }],
    diagnostic: 'rate-limit',
    status: 200,
    limited: true,
  },
  {
    stderr: '',
    errors: [
      ...Array.from({ length: 16 }, () => ({
        type: 'CONTROLLED_ERROR',
        message: 'Controlled GraphQL failure',
      })),
      { type: 'RATE_LIMITED', message: 'API rate limit exceeded' },
    ],
    diagnostic: 'rate-limit outside the diagnostic sample',
    diagnostics: ['graphql', 'rate-limit'],
    status: 200,
    limited: true,
  },
  { stderr: 'gh: authentication failed', diagnostic: 'authentication' },
  {
    stderr: 'gh: To get started with GitHub CLI, please run: gh auth login',
    diagnostic: 'authentication',
  },
  {
    stderr: 'error connecting to api.github.com: lookup api.github.com: no such host',
    diagnostic: 'dns',
  },
  {
    stderr:
      'Post "https://api.github.com/graphql": tls: failed to verify certificate: x509: certificate signed by unknown authority',
    diagnostic: 'tls',
  },
  { stderr: 'gh: connection refused', diagnostic: 'connection' },
  {
    stderr: '',
    errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration' }],
    diagnostic: 'permissions',
  },
  {
    stderr: '',
    errors: [{ message: "Field 'unavailable' doesn't exist on type 'Repository'" }],
    diagnostic: 'graphql-schema',
  },
  { stderr: 'gh: unrecognized controlled failure', diagnostic: 'unclassified-provider-error' },
])(
  'preserves a safe $diagnostic cause through the budgeted GitHub adapter',
  drivenAdapterIntegrationTests,
  async (failure) =>
    withGithub(async (host, stop) => {
      const secret = 'controlled-credential-that-must-not-be-recorded';
      await host.nodeCommand(
        'gh',
        `
      if (${JSON.stringify(failure.status ?? null)} !== null) {
        console.error('< HTTP/2.0 ${failure.status ?? 200}');
        console.error('< X-Ratelimit-Resource: graphql');
        console.error('< X-Ratelimit-Limit: 5000');
        console.error('< X-Ratelimit-Remaining: 4900');
        console.error('< X-Ratelimit-Reset: ' + (Math.ceil(Date.now()/1000)+3600));
        console.error('');
      }
      console.error('> Authorization: Bearer ${secret}');
      console.error(JSON.stringify({ debugBody: ${JSON.stringify(secret)} }));
      console.error(${JSON.stringify(`${failure.stderr} ${secret}`)});
      console.log(JSON.stringify(${JSON.stringify({ errors: failure.errors?.map((error) => ({ ...error, message: `${error.message} ${secret}` })) })}));
      process.exitCode = ${failure.errors ? 0 : 1};
    `
      );
      host.github.setQuota('graphql', { limit: 5000 });
      const requests = githubRequests({
        project: host.repository,
        github: host.github.github,
        directory: `${host.directory}/state`,
        signal: stop.signal,
      });
      const pending = requests(['api', 'graphql', '-f', 'query=query { viewer { login } }']);
      await expect(pending).rejects.toMatchObject({
        message: 'GitHub request failed',
        cause: {
          diagnostics: failure.diagnostics ?? [failure.diagnostic],
          rateLimited: failure.limited ?? false,
        },
      });
      const error = await pending.catch((cause) => cause);
      expect(inspect(error, { depth: null })).not.toContain(secret);
      if (failure.status === 200)
        expect(error).toMatchObject({
          cause: { responses: [{ status: 200, resource: 'graphql', remaining: 4900 }] },
        });
    })
);

it(
  'retains only valid rate headers from each response in GitHub failure evidence',
  drivenAdapterIntegrationTests,
  async () =>
    withGithub(
      async (host, stop, startedAt) => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(startedAt);
        const reset = 2_000_000_000;
        const retryAfter = 'x'.repeat(128);
        const stderr = [
          '< HTTP/2.0 200',
          '< x-RateLimit-Resource: graphql  ',
          '< X-Ratelimit-Remaining: 4900',
          `< X-Ratelimit-Reset: ${reset}`,
          '< X-Ratelimit-Remaining: 1e4',
          '< X-Ratelimit-Reset: 9007199254740992',
          '',
          '< X-Ratelimit-Remaining: 0',
          '< HTTP/2.0 429',
          `< Retry-After:  ${retryAfter}y  `,
        ].join('\n');
        await host.nodeCommand(
          'gh',
          `
      process.stderr.write(${JSON.stringify(stderr)});
      process.exitCode = 1;
    `
        );
        host.github.setQuota('graphql', { limit: 5000 });
        const requests = githubRequests({
          project: host.repository,
          github: host.github.github,
          directory: `${host.directory}/state`,
          signal: stop.signal,
        });
        await expect(
          requests(['api', 'graphql', '-f', 'query=query { viewer { login } }'])
        ).rejects.toMatchObject({
          message: 'GitHub request failed',
          cause: {
            responses: [
              {
                status: 200,
                resource: 'graphql',
                remaining: 4900,
                reset: 2_000_000_000_000,
                retryAfter: undefined,
              },
              {
                status: 429,
                resource: undefined,
                remaining: undefined,
                reset: undefined,
                retryAfter,
              },
            ],
          },
        });
      },
      Date.UTC(2026, 0, 1)
    )
);

it(
  'retains successful GitHub output when stderr contains diagnostic-looking text',
  drivenAdapterIntegrationTests,
  async () =>
    withGithub(async (host, stop) => {
      await host.nodeCommand(
        'gh',
        `
      console.error('gh: authentication failed in an unrelated diagnostic example');
      console.log(JSON.stringify({ data: { viewer: { login: 'controlled' } } }));
    `
      );
      host.github.setQuota('graphql', { limit: 5000 });
      const requests = githubRequests({
        project: host.repository,
        github: host.github.github,
        directory: `${host.directory}/state`,
        signal: stop.signal,
      });
      expect(await requests(['api', 'graphql', '-f', 'query=query { viewer { login } }'])).toEqual({
        data: { viewer: { login: 'controlled' } },
      });
    })
);
