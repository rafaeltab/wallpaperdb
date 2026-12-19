import { expect, it, vi } from 'vitest';
import type { FactoryV2Snapshot } from '@wallpaperdb/factory-http-contract';
import { protocol, serviceCompositionTests } from '@wallpaperdb/factory-test-fixtures';
import { startFactory } from '../src/composition/index.js';

type Host = Awaited<ReturnType<typeof protocol>>;

const hostingPermissions = [
  'actions-read',
  'issues-read',
  'issues-write',
  'pull-requests-read',
  'pull-requests-write',
  'project-read',
  'project-write',
] as const;

async function startedFactory(
  arrange: (host: Host) => Promise<void>,
  inspect: (host: Host, board: FactoryV2Snapshot) => Promise<void>
) {
  const host = await protocol();
  vi.stubEnv('PATH', `${host.directory}:${process.env.PATH}`);
  vi.stubEnv('FACTORY_FIXTURE', host.configFile);
  let service: Awaited<ReturnType<typeof startFactory>> | undefined;
  try {
    await arrange(host);
    service = await startFactory({
      ...host.mcpEnvironment,
      ...host.githubEnvironment,
      FACTORY_PROJECT: host.repository,
      FACTORY_T3_PROJECT_ID: 'project-id',
      FACTORY_BASE: host.base,
      FACTORY_T3_BINARY: host.binary,
      FACTORY_STATE: `${host.directory}/state`,
      FACTORY_PORT: '0',
    });
    await inspect(host, (await service.app.inject('/api/v2/board')).json<FactoryV2Snapshot>());
  } finally {
    await service?.close();
    vi.unstubAllEnvs();
    await host.cleanup();
  }
}

const loginReads = async (host: Host) =>
  (await host.calls()).filter(({ binary, args }) => binary === 'gh' && args[0] === 'auth');

it('checks its GitHub permissions with the token of the gh login', serviceCompositionTests, () =>
  startedFactory(
    (host) => host.save({ planning: { candidates: [], issues: [], openPulls: [] } }),
    async (host, board) => {
      expect(board.meta.factory.permissions?.checks).toEqual(
        expect.arrayContaining(
          hostingPermissions.map((permission) => ({ permission, state: 'granted' }))
        )
      );
      const startup = host.github.requests().map(({ operation }) => operation);
      expect(startup[0]).toBe('readRateLimit');
      expect(startup.slice(1).sort()).toEqual([
        'checkIssueAccess',
        'checkProjectAccess',
        'checkPullRequestAccess',
        'listWorkflowRuns',
        'readRepository',
      ]);
      expect(host.github.http?.requests().map(({ headers }) => headers.authorization)).toEqual(
        startup.map(() => `Bearer ${host.github.http?.token}`)
      );
      expect(await loginReads(host)).toEqual([{ binary: 'gh', args: ['auth', 'token'] }]);
    }
  )
);

it(
  'starts without a gh login and reports its GitHub permissions missing',
  serviceCompositionTests,
  () =>
    startedFactory(
      (host) =>
        host.save({
          githubToken: undefined,
          planning: { candidates: [], issues: [], openPulls: [] },
        }),
      async (host, board) => {
        expect(board.meta.factory.permissions).toMatchObject({
          automationBlocked: true,
          checks: expect.arrayContaining(
            hostingPermissions.map((permission) => ({ permission, state: 'missing' }))
          ),
        });
        expect(host.github.http?.requests()).toEqual([]);
        expect(await loginReads(host)).toEqual([{ binary: 'gh', args: ['auth', 'token'] }]);
      }
    )
);

it(
  'leaves its GitHub permissions unverified when gh dies before answering with the login',
  serviceCompositionTests,
  async () => {
    const logged = vi.spyOn(console, 'log');
    try {
      await startedFactory(
        async (host) => {
          await host.nodeCommand('gh', "process.kill(process.pid, 'SIGKILL');");
        },
        async (host, board) => {
          expect(board.meta.factory.permissions?.checks).toEqual(
            expect.arrayContaining(
              hostingPermissions.map((permission) => ({ permission, state: 'unverified' }))
            )
          );
          expect(host.github.http?.requests()).toEqual([]);
          expect(logged.mock.calls.flat().join('\n')).toContain('GitHub login could not be read');
        }
      );
    } finally {
      logged.mockRestore();
    }
  }
);
