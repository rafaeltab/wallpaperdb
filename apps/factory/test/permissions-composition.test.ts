import { Effect } from 'effect';
import {
  fileStore,
  sqliteAttemptStore,
  sqliteObservations,
} from '@wallpaperdb/factory-adapter-store';
import { expect, it, vi } from 'vitest';
import { startFactory } from '../src/composition/index.js';
import type { FactoryV2Snapshot } from '@wallpaperdb/factory-http-contract';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { requireFixture } from '@wallpaperdb/factory-test-fixtures';
import { serviceCompositionTests } from '@wallpaperdb/factory-test-fixtures';

it(
  'serves permission diagnostics and issue reads while denying automatic and manual starts',
  serviceCompositionTests,
  async () => {
    const host = await protocol({ origin: true });
    vi.stubEnv('PATH', `${host.directory}:${process.env.PATH}`);
    vi.stubEnv('FACTORY_FIXTURE', host.configFile);
    let service: Awaited<ReturnType<typeof startFactory>> | undefined;
    try {
      const state = `${host.directory}/state`;
      const updatedAt = new Date().toISOString();
      const retainedAt = Date.parse(updatedAt) - 60_000;
      const attempts = sqliteAttemptStore(state);
      const attempt = {
        id: '8c71edeb-14d1-4899-9bcb-040c4bf0a152',
        revision: 0,
        startedAt: retainedAt,
        deadline: 0,
        phase: 'discovery' as const,
      };
      await Effect.runPromise(attempts.create(attempt));
      await Effect.runPromise(
        attempts.save({
          ...attempt,
          revision: 1,
          phase: 'failed',
          finishedAt: retainedAt,
          detail: 'Previous plan unavailable',
        })
      );
      await Effect.runPromise(
        fileStore(state).reserve({
          id: 'retained-job',
          issue: 580,
          issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/580',
          base: host.base,
          branch: 'factory/retained-job',
          context: '',
          createdAt: retainedAt,
          expectedStage: 'implementation',
        })
      );
      await Effect.runPromise(
        sqliteObservations(state).refresh({
          startedAt: retainedAt,
          observedAt: retainedAt,
          facts: {
            issues: [],
            pullRequests: [
              {
                number: 50,
                url: 'https://github.com/rafaeltab/wallpaperdb/pull/50',
                state: 'OPEN',
                head: host.base,
                headBranch: 'feature',
                base: host.base,
                baseBranch: 'main',
                linkedIssues: [580],
                crossReferencedIssues: [],
                review: 'UNKNOWN',
                ci: 'UNKNOWN',
                evidenceHead: host.base,
              },
            ],
          },
        })
      );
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
          projectPages: [
            {
              data: {
                user: {
                  projectV2: {
                    id: 'P7',
                    items: {
                      nodes: [
                        {
                          id: 'redacted-pr',
                          type: 'REDACTED',
                          updatedAt,
                          isArchived: false,
                          content: null,
                        },
                        {
                          id: 'readable-issue',
                          type: 'ISSUE',
                          updatedAt,
                          isArchived: false,
                          content: {
                            __typename: 'Issue',
                            number: 580,
                            url: 'https://github.com/rafaeltab/wallpaperdb/issues/580',
                            state: 'OPEN',
                            updatedAt,
                          },
                        },
                      ],
                      pageInfo: { hasNextPage: false, endCursor: null },
                    },
                  },
                },
              },
            },
          ],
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
      const configuration = {
        ...host.mcpEnvironment,
        FACTORY_PROJECT: host.repository,
        FACTORY_T3_PROJECT_ID: 'project-id',
        FACTORY_BASE: host.base,
        FACTORY_T3_BINARY: host.binary,
        FACTORY_STATE: state,
        FACTORY_PORT: '0',
      };
      service = await startFactory(configuration);
      const first = (await service.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      expect(first.meta.factory.permissions).toMatchObject({
        automationBlocked: true,
        checks: expect.arrayContaining([
          { permission: 'issues-read', state: 'granted' },
          { permission: 'pull-requests-read', state: 'missing' },
        ]),
      });
      expect(await service.start(581)).toEqual({ kind: 'rejected' });
      expect(await service.submitPreview()).toEqual({ kind: 'permissions-blocked' });
      const board = await vi.waitFor(
        async () => {
          const board = (
            await requireFixture(service, 'service').app.inject('/api/v2/board')
          ).json<FactoryV2Snapshot>();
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
          return board;
        },
        { timeout: 5000, interval: 30 }
      );
      const current = await service.schedule();
      expect(current.state.admissions.map((admission) => admission.issue)).toEqual([580]);
      expect(current.observations.items?.['pull:50']?.observedAt).toBe(retainedAt);
      expect(current.observations.facts?.pullRequests).toMatchObject([
        { number: 50, linkedIssues: [580] },
      ]);
      const cancel = Object.values(board.entities.actions).find(
        (action) => action.kind === 'cancel'
      );
      if (cancel?.availability.state !== 'available')
        throw new Error('Cancel is unavailable for the retained intent');
      const response = await service.app.inject({
        method: 'POST',
        url: '/api/v2/commands',
        payload: {
          commandId: '4a8196b8-8fbd-4bed-bb7f-b3ab30b3b2d8',
          kind: 'cancel',
          actionId: cancel.id,
          precondition: cancel.availability.precondition,
          payload: {},
        },
      });
      expect(response.statusCode).toBe(202);
      await vi.waitFor(async () =>
        expect(
          (await requireFixture(service, 'service').schedule()).localWork[0]?.control.cancelled
        ).toBe(true)
      );
      expect(
        (await host.calls()).filter(
          (call) =>
            call.binary === 't3' &&
            call.args[0] === 'thread' &&
            call.args[1] === 'start' &&
            !call.args.includes('--help')
        )
      ).toEqual([]);
      await service.close();
      await host.save({ permissions: { issues: { body: [] }, pulls: { body: [] } } });
      service = await startFactory(configuration);
      const restored = (await service.app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      expect(restored.meta.factory.permissions?.automationBlocked).toBe(false);
      expect(restored.meta.coverage.reasons).toContainEqual({
        code: 'pull-requests-unavailable',
        message: 'Pull request data is unavailable.',
      });
    } finally {
      await service?.close();
      vi.unstubAllEnvs();
      await host.cleanup();
    }
  }
);
