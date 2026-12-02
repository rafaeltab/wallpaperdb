import { expect, it, vi } from 'vitest';
import { startFactory } from '../src/composition/index.js';
import type { FactoryV2Snapshot } from '../src/http/index.js';
import { protocol } from './fixtures/setup.js';

it('serves permission diagnostics and issue reads while denying automatic and manual starts', async () => {
  const host = await protocol({ origin: true });
  vi.stubEnv('PATH', host.directory + ':' + process.env.PATH);
  vi.stubEnv('FACTORY_FIXTURE', host.configFile);
  let service: Awaited<ReturnType<typeof startFactory>> | undefined;
  try {
    await host.save({
      permissions: {
        pulls: { status: 403, error: 'Resource not accessible by personal access token' },
        issues: { body: [{ number: 580 }] },
        repository: {
          body: { private: false, permissions: { push: true } },
          scopes: 'repo, project',
        },
        project: {
          body: {
            data: { user: { projectV2: { viewerCanUpdate: true, items: { totalCount: 1 } } } },
          },
        },
      },
      planning: {
        candidates: [580],
        issues: [
          {
            number: 580,
            title: 'Readable issue',
            updatedAt: new Date().toISOString(),
            body: 'Implement a ready issue',
            state: 'OPEN',
            url: 'https://github.com/rafaeltab/wallpaperdb/issues/580',
            author: { login: 'rafaeltab' },
            labels: [{ id: 'ready-label', name: 'ready-for-agent', color: '226622' }],
            comments: [],
          },
        ],
      },
    });
    service = await startFactory({
      ...host.mcpEnvironment,
      FACTORY_PROJECT: host.repository,
      FACTORY_T3_PROJECT_ID: 'project-id',
      FACTORY_BASE: host.base,
      FACTORY_T3_BINARY: host.binary,
      FACTORY_STATE: host.directory + '/state',
      FACTORY_PORT: '0',
    });
    const first = (await service.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
    expect(first.meta.factory.permissions).toMatchObject({
      automationBlocked: true,
      checks: expect.arrayContaining([
        { permission: 'issues-read', state: 'granted' },
        { permission: 'pull-requests-read', state: 'missing' },
      ]),
    });
    expect(await service.start(580)).toEqual({ kind: 'rejected' });
    expect(await service.submitPreview()).toEqual({ kind: 'permissions-blocked' });
    await vi.waitFor(
      async () => {
        const board = (await service!.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
        expect(board.entities.issues['issue:rafaeltab/wallpaperdb/580']?.metadata).toMatchObject({
          state: 'known',
          value: { title: 'Readable issue' },
        });
        expect(board.meta.coverage.reasons).toContainEqual({
          code: 'pull-requests-unavailable',
          message: 'Pull request data is unavailable.',
        });
        const actions = Object.values(board.entities.actions);
        expect(actions.find((a) => a.kind === 'configure')?.availability.state).toBe('available');
        expect(actions.find((a) => a.kind === 'start')?.availability.state).toBe('disabled');
      },
      { timeout: 5000, interval: 30 }
    );
    expect((await service.schedule()).state.admissions).toEqual([]);
    expect(
      (await host.calls()).filter(
        (call) =>
          call.binary === 't3' &&
          call.args[0] === 'thread' &&
          call.args[1] === 'start' &&
          !call.args.includes('--help')
      )
    ).toEqual([]);
  } finally {
    await service?.close();
    vi.unstubAllEnvs();
    await host.cleanup();
  }
});
