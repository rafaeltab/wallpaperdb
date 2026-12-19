import {
  drivenAdapterIntegrationTests,
  protocol,
  sendTo,
} from '@wallpaperdb/factory-test-fixtures';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { githubIssues } from '../src/index.js';
import { intercepted } from './fixtures/github-reads.js';

it(
  'translates external issue observations and rejects unverified or malformed dependency evidence',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    try {
      let statusReads = 0;
      const send = sendTo(
        intercepted(host.github.github, {
          beforeSelection({ issues }) {
            if (issues.fields.includes('projectItems')) statusReads += 1;
          },
        })
      );
      const adapter = githubIssues({
        project: host.repository,
        send,
        base: host.base,
      });
      expect(await Effect.runPromise(adapter.inspect(576))).toEqual({
        open: true,
        author: 'rafaeltab',
        labels: ['ready-for-agent'],
        projectStatus: 'Planned',
        blockers: [],
        blockersReady: true,
        url: 'https://github.com/rafaeltab/wallpaperdb/issues/576',
        title: 'Controlled issue',
      });
      await host.save({ projectStatuses: { 576: 'In Progress' } });
      expect(await Effect.runPromise(adapter.inspect(576))).toMatchObject({
        projectStatus: 'In Progress',
      });
      await host.save({ projectStatuses: { 576: null } });
      expect(await Effect.runPromise(adapter.inspect(576))).toMatchObject({ projectStatus: null });
      await host.save({ projectStatusFailure: true });
      await expect(Effect.runPromise(adapter.inspect(576))).rejects.toMatchObject({
        _tag: 'Unavailable',
      });
      expect(await Effect.runPromise(adapter.inspect(576, { continuation: true }))).toMatchObject({
        open: true,
        projectStatus: null,
      });
      const continuationReads = statusReads;
      await Effect.runPromise(adapter.inspect(576, { continuation: true }));
      expect(statusReads).toBe(continuationReads);
      await host.save({
        projectStatusFailure: false,
        projectStatuses: {},
        issueStates: { 576: 'CLOSED' },
      });
      const before = statusReads;
      expect(await Effect.runPromise(adapter.inspect(576))).toMatchObject({
        open: false,
        projectStatus: null,
      });
      expect(statusReads).toBe(before);
      await host.save({ issueStates: {} });
      await host.save({ blockers: [{ number: 573, state: 'open' }] });
      expect(await Effect.runPromise(adapter.inspect(576))).toMatchObject({ blockersReady: false });
      await host.save({
        body: '## Blocked by\nhttps://github.com/rafaeltab/wallpaperdb/issues/573',
      });
      expect(await Effect.runPromise(adapter.inspect(576))).toMatchObject({ blockersReady: false });
      for (const body of ['Blocked by: #573', '## Blocked by\n- #573', 'Blocked by: #573, #574']) {
        await host.save({ body });
        expect(await Effect.runPromise(adapter.inspect(576))).toMatchObject({
          blockersReady: false,
        });
      }
      await host.save({
        blockers: [{ number: 573, state: 'open' }],
        body: 'Blocked by: #573, #574',
      });
      expect(await Effect.runPromise(adapter.inspect(576))).toMatchObject({
        blockers: [573, 574],
        blockersReady: false,
      });
      await host.save({ body: 'Parent: #573' });
      expect(await Effect.runPromise(adapter.inspect(576))).toMatchObject({ blockersReady: true });
      const verified = githubIssues({
        project: host.repository,
        send,
        base: host.base,
        readyPrerequisites: () => Effect.succeed([{ issue: 573, pr: 591, commit: host.base }]),
      });
      await host.save({ blockers: [{ number: 573, state: 'open' }], prHead: host.base });
      expect(await Effect.runPromise(verified.inspect(576))).toMatchObject({ blockersReady: true });
      await host.save({
        body: `Blocked by: #573\nParent: #571\nhttps://github.com/rafaeltab/wallpaperdb/pull/591 ${host.base}`,
        prHead: host.base,
      });
      expect(await Effect.runPromise(verified.inspect(576))).toMatchObject({ blockersReady: true });
      await host.save({ blockers: [{ number: 573, state: 'open' }], prHead: 'b'.repeat(40) });
      expect(await Effect.runPromise(verified.inspect(576))).toMatchObject({
        blockersReady: false,
      });
      await host.save({
        blockers: [{ number: 573, state: 'closed' }],
        issueStates: { 573: 'CLOSED' },
        defaultBranch: { name: 'main', tip: host.base },
      });
      expect(await Effect.runPromise(adapter.inspect(576))).toMatchObject({ blockersReady: false });
      await host.save({
        blockers: Array.from({ length: 101 }, (_, index) => ({ number: index + 1, state: 'open' })),
      });
      expect(await Effect.runPromise(adapter.inspect(576))).toMatchObject({ blockersReady: false });
      host.github.failNextRequest({ kind: 'http-status', status: 502 });
      await expect(Effect.runPromise(adapter.inspect(576))).rejects.toMatchObject({
        _tag: 'Unavailable',
      });
    } finally {
      await host.cleanup();
    }
  }
);

it(
  'selects a verified child base and blocks divergent prerequisites using real Git ancestry',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    try {
      const { execFileSync } = await import('node:child_process');
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', host.repository, ...args], { encoding: 'utf8' }).trim();
      git(
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'A'
      );
      const a = git('rev-parse', 'HEAD');
      git('checkout', '-b', 'fork', host.base);
      git(
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'divergent'
      );
      const divergent = git('rev-parse', 'HEAD');
      const adapter = githubIssues({
        project: host.repository,
        send: sendTo(host.github.github),
        base: host.base,
        readyPrerequisites: () =>
          Effect.succeed([
            { issue: 573, pr: 591, commit: a },
            { issue: 574, pr: 592, commit: divergent },
          ]),
      });
      await host.save({
        blockers: [{ number: 573, state: 'open' }],
        prerequisiteHeads: { 591: a, 592: divergent },
      });
      expect(await Effect.runPromise(adapter.inspect(576))).toMatchObject({
        blockersReady: true,
        prerequisite: { base: a, prBase: 'factory/pr-591' },
      });
      await host.save({
        blockers: [
          { number: 573, state: 'open' },
          { number: 574, state: 'open' },
        ],
        prerequisiteHeads: { 591: a, 592: divergent },
      });
      const divergentReadiness = await Effect.runPromise(adapter.inspect(576));
      expect(divergentReadiness).toMatchObject({
        blockersReady: false,
        blockedReason: 'No verified prerequisite publication contains all required code',
      });
      await host.save({
        blockers: [{ number: 573, state: 'open' }],
        prerequisiteHeads: { 591: a },
        prerequisiteCI: 'FAILURE',
      });
      expect(await Effect.runPromise(adapter.inspect(576))).toMatchObject({ blockersReady: false });
    } finally {
      await host.cleanup();
    }
  }
);
it(
  'continues observing an eligible issue without scanning unrelated ready publications',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    try {
      await host.save({ prHead: host.base, base: host.base });
      const pullRequestReads: number[] = [];
      const adapter = githubIssues({
        project: host.repository,
        send: sendTo(
          intercepted(host.github.github, {
            beforeSelection: ({ pullRequests }) =>
              void pullRequestReads.push(...pullRequests.numbers),
          })
        ),
        base: host.base,
        readyPrerequisites: () =>
          Effect.succeed(
            Array.from({ length: 101 }, (_, index) => ({
              issue: index + 1,
              pr: index + 101,
              commit: host.base,
            }))
          ),
      });
      expect(await Effect.runPromise(adapter.inspect(585))).toMatchObject({
        open: true,
        blockersReady: true,
      });
      expect(pullRequestReads).toEqual([]);
    } finally {
      await host.cleanup();
    }
  }
);
