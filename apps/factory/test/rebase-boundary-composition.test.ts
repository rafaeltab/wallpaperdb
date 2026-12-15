import { Effect } from 'effect';
import { joinFixture } from './fixtures/join.js';
import { readFile } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { startFactory } from '../src/composition/index.js';
import { fileScheduleStore } from '@wallpaperdb/factory-adapter-store';
import type { ActionRecord } from '@wallpaperdb/factory-capabilities/plan';
import { receivedWrites } from '@wallpaperdb/factory-test-fixtures';
import { serviceCompositionTests } from '@wallpaperdb/factory-test-fixtures';

it.each([
  { assignment: 'before', topicNumber: 104, topicBranch: 'C', target: 'A', files: 'C.txt' },
  { assignment: 'after', topicNumber: 102, topicBranch: 'B', target: 'D', files: 'A.txt\nB.txt' },
] as const)(
  'uses the old boundary when the PR targets the branch $assignment its rewrite',
  serviceCompositionTests,
  async ({ assignment, topicNumber, topicBranch, target, files }) => {
    const f = await joinFixture();
    const state = f.host.directory;
    let service: Awaited<ReturnType<typeof startFactory>> | undefined;
    try {
      const topic = { kind: 'pr' as const, pr: topicNumber, head: f.git('rev-parse', topicBranch) };
      const oldTarget = f.git('rev-parse', target);
      const history: ActionRecord[] = [];
      let changed: string;
      if (assignment === 'before') {
        changed = f.git(
          'commit-tree',
          `${f.host.base}^{tree}`,
          '-p',
          f.host.base,
          '-m',
          'External base rewrite'
        );
      } else {
        f.git('switch', '--detach', f.host.base);
        f.git('cherry-pick', oldTarget);
        changed = f.git('rev-parse', 'HEAD');
        history.push({
          state: 'published',
          action: {
            kind: 'rebase',
            id: 'old-rebase',
            reason: 'Move D before B targets it',
            dependsOn: [],
            topic: { kind: 'pr', pr: 103, head: oldTarget },
            destination: { kind: 'branch', branch: 'main' },
          },
          result: {
            kind: 'published-pr',
            pr: 103,
            url: 'https://github.com/rafaeltab/wallpaperdb/pull/103',
            head: changed,
            rebase: {
              branch: target,
              previousHead: oldTarget,
              previousTarget: 'B',
              target: 'main',
              onto: f.host.base,
              previousChecks: [],
            },
          },
        });
      }
      f.git(
        'push',
        `--force-with-lease=refs/heads/${target}:${oldTarget}`,
        'origin',
        `${changed}:refs/heads/${target}`
      );
      f.git('update-ref', `refs/heads/${target}`, changed, oldTarget);
      f.git('push', 'origin', `${f.host.base}:refs/heads/main`);
      const fixture = JSON.parse(await readFile(f.host.configFile, 'utf8'));
      await f.host.save({
        ...fixture,
        join: {
          ...fixture.join,
          prs:
            assignment === 'before'
              ? fixture.join.prs
              : {
                  ...fixture.join.prs,
                  102: { branch: 'B', base: 'D' },
                  103: { branch: 'D', base: 'main' },
                },
          managedBaseChanges: {
            [topicNumber]:
              assignment === 'after'
                ? [{ __typename: 'BaseRefChangedEvent' }]
                : [
                    {
                      __typename: 'BaseRefForcePushedEvent',
                      ref: { prefix: 'refs/heads/', name: target },
                      beforeCommit: { oid: oldTarget },
                    },
                  ],
          },
        },
      });
      expect(
        await Effect.runPromise(
          fileScheduleStore(state).save({
            revision: 0,
            allowance: 1,
            concurrency: 1,
            paused: false,
            admissions: [],
            actions: [
              ...history,
              {
                state: 'queued',
                action: {
                  id: 'existing-pr',
                  kind: 'rebase',
                  reason: 'Move the existing topic to main',
                  dependsOn: [],
                  topic,
                  destination: { kind: 'branch', branch: 'main' },
                },
              },
            ],
          })
        )
      ).toBe(true);
      service = await startFactory({
        ...f.host.mcpEnvironment,
        ...f.host.githubEnvironment,
        FACTORY_PROJECT: f.host.repository,
        FACTORY_T3_PROJECT_ID: 'project-id',
        FACTORY_BASE: f.host.base,
        FACTORY_T3_BINARY: f.host.binary,
        FACTORY_STATE: state,
        FACTORY_PORT: '0',
      });
      const running = service;
      const result = await vi.waitFor(
        async () => {
          const current = (await running.schedule()).state.actions?.find(
            ({ action }) => action.id === 'existing-pr'
          );
          if (current?.state !== 'published') throw new Error(JSON.stringify(current));
          return current.result;
        },
        { timeout: 15000, interval: 30 }
      );
      expect(result).toMatchObject({
        pr: topicNumber,
        rebase: { target: 'main', onto: f.host.base },
      });
      expect(
        f.git('ls-remote', '--heads', 'origin', `refs/heads/${topicBranch}`).split(/\s/)[0]
      ).toBe(result.head);
      expect(f.git('diff', '--name-only', f.host.base, result.head)).toBe(files);
      expect(await f.host.github.github.readPullRequest(topicNumber)).toMatchObject({
        ok: true,
        value: { baseRefName: 'main' },
      });
      expect(receivedWrites(f.host.github)).toEqual([
        {
          method: 'PATCH',
          path: `/repos/rafaeltab/wallpaperdb/pulls/${topicNumber}`,
          body: { base: 'main' },
        },
      ]);
    } finally {
      await service?.close();
      await f.close();
    }
  }
);
