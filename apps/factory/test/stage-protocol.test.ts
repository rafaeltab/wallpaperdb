import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { t3Execution } from '../src/adapters/t3/index.js';
import type { Intent, StageRequest } from '../src/capabilities/job/index.js';
import { protocol } from './fixtures/setup.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';
type Fixture = {
  host: Awaited<ReturnType<typeof protocol>>;
  adapter: ReturnType<typeof t3Execution>;
  intent: Intent;
  request: StageRequest;
  review: StageRequest;
};
function instruction(intent: Intent, request: StageRequest) {
  return {
    role: 'user',
    text: `Factory instruction ${intent.id}:${request.deliveryIndex ?? request.index}.`,
  };
}
function state(intent: Intent, head: string) {
  return {
    version: 1,
    kind: 'state',
    jobId: intent.id,
    implemented: String(intent.issue),
    base: intent.base,
    checked: head,
    reviewed: head,
    published: head,
    checks: { format: true, lint: true, tests: true, coverage: true, crap: true },
  };
}
function response(intent: Intent, head: string) {
  return { role: 'assistant', runId: 'run-1', text: JSON.stringify(state(intent, head)) };
}
async function stageFixture(check: (fixture: Fixture) => Promise<void>) {
  const host = await protocol({ persistentT3Reads: true });
  const previousPath = process.env.PATH;
  process.env.PATH = `${host.directory}:${previousPath}`;
  const previous = process.env.FACTORY_FIXTURE;
  process.env.FACTORY_FIXTURE = host.configFile;
  try {
    const adapter = t3Execution({
      binary: host.binary,
      project: host.repository,
      projectId: 'project-id',
      ...host.mcp,
    });
    const intent: Intent = {
      id: '1',
      issue: 577,
      issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/577',
      base: host.base,
      context: '',
      branch: 'factory/job-1',
      createdAt: 1,
      expectedStage: 'implementation',
    };
    const request: StageRequest = {
      index: 0,
      stage: 'implementation',
      threadId: 'thread-live',
      commit: host.base,
      previousRunId: null,
    };
    const review: StageRequest = { ...request, index: 1, stage: 'review', previousRunId: 'run-1' };
    await Effect.runPromise(adapter.launch(intent));
    await check({ host, adapter, intent, request, review });
  } finally {
    if (previous === undefined) delete process.env.FACTORY_FIXTURE;
    else process.env.FACTORY_FIXTURE = previous;
    process.env.PATH = previousPath;
    await host.cleanup();
  }
}

it(
  'observes the provider ordinal for a continuation whose ordinal exceeds the run count',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      const runId = 'queued-continuation';
      await host.save({
        overrides: { status: 'completed', latestRunId: runId, runCount: 22 },
        recentRuns: [{ runId, ordinal: 38, startedAt: null }],
        messages: [instruction(intent, request), { ...response(intent, host.base), runId }],
      });

      expect(await Effect.runPromise(adapter.observe(intent, request))).toMatchObject({
        kind: 'found',
        run: { id: runId, ordinal: 38 },
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toMatchObject({
        accepted: true,
        runId,
        ordinal: 38,
      });
    })
);

it(
  'waits for a verified owning run before reading completion from a later snapshot',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      await host.save({
        overrides: { status: 'completed' },
        omitFirstOrdinal: true,
        messages: [instruction(intent, request), response(intent, host.base)],
      });

      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toBeNull();
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toMatchObject({
        accepted: true,
        runId: 'run-1',
        ordinal: 1,
      });
    })
);

it.each(['manual-run', 'run-1'])(
  'does not reuse a pre-manual receipt for %s, but accepts a fresh state without replaying the instruction',
  drivenAdapterIntegrationTests,
  (manualRun) =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      const manual = {
        itemId: 'manual-message',
        position: 10,
        createdBy: 'user',
        creationSource: 'web',
        runId: manualRun,
        sourceThreadId: 'thread-live',
        visibility: 'local',
        type: 'user_message',
        status: 'completed',
        text: 'Please make a change',
      };
      const messages = [
        instruction(intent, request),
        response(intent, host.base),
        { role: 'user', runId: manualRun, text: manual.text },
        { role: 'assistant', runId: manualRun, text: 'Done.' },
      ];
      await host.save({
        overrides: { status: 'completed', latestRunId: manualRun, runCount: 9 },
        activity: [manual],
        messages,
      });
      expect(await Effect.runPromise(adapter.observe(intent, request))).toMatchObject({
        manual: { runId: manualRun },
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).not.toMatchObject({
        accepted: true,
      });
      await host.save({
        overrides: { status: 'completed', latestRunId: manualRun, runCount: 9 },
        activity: [manual],
        messages: [...messages, { ...response(intent, host.base), runId: manualRun }],
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toMatchObject({
        accepted: true,
        ordinal: 9,
      });
    })
);

it.each([
  { complete: false, expected: ['tests', 'coverage'] },
  { complete: true, expected: [] },
])(
  'reports implementation validation separately from review/publication: $complete',
  drivenAdapterIntegrationTests,
  ({ complete, expected }) =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      await host.save({
        overrides: { status: 'completed' },
        messages: [
          instruction(intent, request),
          {
            role: 'assistant',
            runId: 'run-1',
            text: JSON.stringify({
              version: 1,
              kind: 'state',
              jobId: intent.id,
              base: intent.base,
              implemented: String(intent.issue),
              checked: host.base,
              checks: { format: true, lint: true, tests: complete, crap: true, coverage: complete },
            }),
          },
        ],
      });
      const evidence = await Effect.runPromise(adapter.inspectStage(intent, request));
      expect(evidence?.accepted).toBe(complete);
      if (!complete)
        expect(evidence?.rejection).toEqual({ kind: 'checks-incomplete', checks: expected });
    })
);

it.each(['implementation', 'review', 'publication', 'babysitting'] as const)(
  'accepts %s state after its instruction despite later turns',
  drivenAdapterIntegrationTests,
  (stage) =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      const current = { ...request, stage, index: 11, ordinal: 12, previousRunId: 'predecessor' };
      const success = response(intent, host.base);
      await host.save({
        overrides: { status: 'completed', latestRunId: 'wake', runCount: 500 },
        messages: [
          instruction(intent, current),
          success,
          { role: 'assistant', text: 'Delayed command completed.' },
        ],
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, current))).toMatchObject({
        accepted: true,
        ordinal: 500,
        stageIndex: 11,
      });
      await host.save({
        overrides: { status: 'completed' },
        messages: [success, instruction(intent, current)],
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, current))).not.toMatchObject({
        accepted: true,
      });
    })
);
it.each([
  { change: { version: 2 }, reason: { kind: 'invalid-response' } },
  { change: { version: undefined }, reason: { kind: 'invalid-response' } },
  { change: { jobId: 'other' }, reason: { kind: 'receipt-mismatch' } },
  { change: { implemented: '999' }, reason: { kind: 'receipt-mismatch' } },
  { change: { base: 'f'.repeat(40) }, reason: { kind: 'comparison-unverified' } },
  { change: { checked: 'f'.repeat(40) }, reason: { kind: 'review-unverified' } },
  { change: { reviewed: 'f'.repeat(40) }, reason: { kind: 'review-unverified' } },
  { change: { published: 'f'.repeat(40) }, reason: { kind: 'publication-unverified' } },
  {
    change: { checks: { format: true, lint: true, tests: true, coverage: true } },
    reason: { kind: 'invalid-response' },
  },
  ...['format', 'lint', 'tests', 'coverage', 'crap'].map((check) => ({
    change: {
      checks: { format: true, lint: true, tests: true, coverage: true, crap: true, [check]: false },
    },
    reason: { kind: 'checks-incomplete', checks: [check] },
  })),
])(
  'rejects a newer incompatible publication response rather than restoring older success: %j',
  drivenAdapterIntegrationTests,
  ({ change, reason }) =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      const current = { ...request, stage: 'publication' as const };
      await host.save({
        overrides: { status: 'completed' },
        messages: [
          instruction(intent, current),
          response(intent, host.base),
          { role: 'assistant', text: JSON.stringify({ ...state(intent, host.base), ...change }) },
        ],
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, current))).toMatchObject({
        accepted: false,
        responseObserved: true,
        rejection: reason,
      });
    })
);
it(
  'does not accept legacy success or a dependency response as completed implementation',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      for (const value of [
        {
          jobId: intent.id,
          stage: 'implementation',
          commit: host.base,
          outcome: '<TASK>COMPLETE</TASK>',
          tests: true,
          coverage: true,
          crap: true,
          reviews: true,
        },
        { version: 1, kind: 'dependencies', jobId: intent.id, requireUnimplementedIssues: ['758'] },
      ]) {
        await host.save({
          overrides: { status: 'completed' },
          messages: [
            instruction(intent, request),
            { role: 'assistant', text: JSON.stringify(value) },
          ],
        });
        expect(await Effect.runPromise(adapter.inspectStage(intent, request))).not.toMatchObject({
          accepted: true,
        });
      }
    })
);
it(
  'requires clean matching Git state and allows fresh review after a publication commit while preserving unrelated commits',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      const current = { ...request, stage: 'publication' as const };
      const binding = await Effect.runPromise(adapter.observe(intent));
      if (binding.kind !== 'found') throw new Error('Missing owner');
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', binding.worktree, ...args], { encoding: 'utf8' }).trim();
      const save = (head: string) =>
        host.save({
          overrides: { status: 'completed' },
          messages: [instruction(intent, current), response(intent, head)],
        });
      await save(host.base);
      expect(await Effect.runPromise(adapter.inspectStage(intent, current))).toMatchObject({
        accepted: true,
      });
      await writeFile(
        join(binding.worktree, 'publication.txt'),
        'necessary publication correction'
      );
      expect(await Effect.runPromise(adapter.inspectStage(intent, current))).toMatchObject({
        accepted: false,
        runId: 'run-1',
        commit: host.base,
        worktreeClean: false,
        rejection: { kind: 'checkout-dirty' },
      });
      git('add', '.');
      git(
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '-m',
        'publication correction'
      );
      const published = git('rev-parse', 'HEAD');
      expect(await Effect.runPromise(adapter.inspectStage(intent, current))).toMatchObject({
        accepted: false,
        runId: 'run-1',
        commit: published,
        worktreeClean: true,
        rejection: { kind: 'head-mismatch' },
      });
      await save(published);
      expect(await Effect.runPromise(adapter.inspectStage(intent, current))).toMatchObject({
        accepted: true,
        commit: published,
      });
      git(
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'unrelated tooling'
      );
      const extra = git('rev-parse', 'HEAD');
      git('branch', 'preserved-extra', extra);
      expect(await Effect.runPromise(adapter.inspectStage(intent, current))).not.toMatchObject({
        accepted: true,
      });
      git('reset', '--hard', published);
      expect(await Effect.runPromise(adapter.inspectStage(intent, current))).toMatchObject({
        accepted: true,
        commit: published,
      });
      expect(git('rev-parse', 'preserved-extra')).toBe(extra);
    })
);
it(
  'resolves omitted publication enrichment through the exact owning thread association',
  drivenAdapterIntegrationTests,
  () =>
    publicationFixture(async ({ host, adapter, intent, request, complete }) => {
      const url = 'https://github.com/rafaeltab/wallpaperdb/pull/999';
      // Complete enrichment remains a valid control and needs no extra metadata read.
      await host.save({
        ...complete,
        overrides: {
          status: 'completed',
          latestRunId: 'run-1',
          runCount: 1,
          pullRequests: [{ url }],
        },
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toMatchObject({
        accepted: true,
        linked: [url],
      });
      expect(
        (await host.calls()).filter((c) => c.args[1] === 'list_thread_pull_requests')
      ).toHaveLength(0);
      await host.save({
        ...complete,
        omitTranscriptPullRequests: true,
        associationReply: { structuredContent: { pullRequests: [{ url, source: 'agent' }] } },
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toMatchObject({
        accepted: true,
        linked: [url],
      });
      const reads = (await host.calls()).filter((c) => c.args[1] === 'list_thread_pull_requests');
      expect(reads).toHaveLength(1);
      expect(JSON.parse(reads[0].args[2])).toEqual({ threadId: 'thread-live' });
      expect(
        (await host.calls()).filter((c) => ['start', 'send'].includes(c.args[1]))
      ).toHaveLength(1);
    })
);

it(
  'preserves an explicitly empty publication transcript association',
  drivenAdapterIntegrationTests,
  () =>
    publicationFixture(async ({ host, adapter, intent, request, complete }) => {
      const url = 'https://github.com/rafaeltab/wallpaperdb/pull/999';
      await host.save({
        ...complete,
        overrides: { status: 'completed', latestRunId: 'run-1', runCount: 1, pullRequests: [] },
        associationReply: { structuredContent: { pullRequests: [{ url, source: 'agent' }] } },
      });

      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toMatchObject({
        accepted: true,
        linked: [],
      });
      expect(
        (await host.calls()).filter((call) => call.args[1] === 'list_thread_pull_requests')
      ).toHaveLength(0);
    })
);

it.each([
  { name: 'empty', pulls: [], linked: [] },
  {
    name: 'unrelated',
    pulls: [{ url: 'https://github.com/other/repo/pull/1', source: 'manual' }],
    linked: ['https://github.com/other/repo/pull/1'],
  },
  {
    name: 'conflicting',
    pulls: [
      { url: 'https://github.com/rafaeltab/wallpaperdb/pull/998', source: 'agent' },
      { url: 'https://github.com/rafaeltab/wallpaperdb/pull/999', source: 'agent' },
    ],
    linked: [
      'https://github.com/rafaeltab/wallpaperdb/pull/998',
      'https://github.com/rafaeltab/wallpaperdb/pull/999',
    ],
  },
  {
    name: 'dismissed stack',
    pulls: [
      { url: 'https://github.com/rafaeltab/wallpaperdb/pull/999', source: 'stack-dismissed' },
    ],
    linked: [],
  },
])(
  'preserves $name authoritative association evidence without inventing ownership',
  drivenAdapterIntegrationTests,
  ({ pulls, linked }) =>
    publicationFixture(async ({ host, adapter, intent, request, complete }) => {
      await host.save({
        ...complete,
        omitTranscriptPullRequests: true,
        associationReply: { structuredContent: { pullRequests: pulls } },
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toMatchObject({
        accepted: true,
        linked,
      });
      expect(
        (await host.calls()).filter((c) => ['start', 'send'].includes(c.args[1]))
      ).toHaveLength(1);
    })
);

it.each([
  { isError: true },
  { structuredContent: {} },
  { structuredContent: { pullRequests: null } },
])(
  'keeps unavailable or malformed association metadata unverified: %j',
  drivenAdapterIntegrationTests,
  (associationReply) =>
    publicationFixture(async ({ host, adapter, intent, request, complete }) => {
      await host.save({ ...complete, omitTranscriptPullRequests: true, associationReply });
      await expect(Effect.runPromise(adapter.inspectStage(intent, request))).rejects.toMatchObject({
        _tag: 'Unavailable',
        operation: 'inspect-stage',
      });
      expect(
        (await host.calls()).filter((c) => ['start', 'send'].includes(c.args[1]))
      ).toHaveLength(1);
    })
);

function publicationFixture(check: (fixture: Fixture & { complete: object }) => Promise<void>) {
  return stageFixture(async (fixture) => {
    const { host, intent } = fixture;
    const request = { ...fixture.request, stage: 'publication' as const, index: 2 };
    const adapter = t3Execution({
      binary: host.binary,
      project: host.repository,
      projectId: 'project-id',
      ...host.mcp,
    });
    const complete = {
      overrides: { status: 'completed', latestRunId: 'run-1', runCount: 1 },
      messages: [instruction(intent, request), response(intent, host.base)],
    };
    await check({ ...fixture, adapter, request, complete });
  });
}

it(
  'retains a state response after delayed assistant prose without accepting a later negative state',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      const instruction = {
        role: 'user',
        text: `Use $implement for ${intent.issueUrl} in this bound checkout against ${intent.base}. Factory instruction ${intent.id}:0.`,
      };
      const state = {
        version: 1,
        kind: 'state',
        jobId: intent.id,
        base: intent.base,
        implemented: String(intent.issue),
        checked: host.base,
        checks: { format: true, lint: true, tests: true, coverage: true, crap: true },
      };
      const success = { role: 'assistant', runId: 'run-1', text: JSON.stringify(state) };
      const prose = {
        role: 'assistant',
        runId: 'notification',
        text: 'The delayed command has finished.',
      };
      const overrides = { status: 'completed', latestRunId: 'notification', runCount: 2 };
      await host.save({ overrides, messages: [instruction, success, prose] });
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toMatchObject({
        accepted: true,
        commit: host.base,
      });
      await host.save({
        overrides,
        messages: [
          instruction,
          success,
          {
            ...success,
            text: JSON.stringify({ ...state, checks: { ...state.checks, lint: false } }),
          },
          prose,
        ],
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).not.toMatchObject({
        accepted: true,
      });
    })
);

it.each([
  '{"version":1,"kind":"state","checks":{"lint":false},',
  '{"checks":{"lint":false},"jobId":"1",',
  '{"kind":"dependencies","version":1,"requireUnimplementedIssues":["758"],',
  '{"version":2,"kind":"state",',
  String.raw`{"\u0076ersion":1,"\u006bind":"state","checks":{"lint":false},`,
  String.raw`{"\u006bind":"st\u0061te","checks":{"lint":false},`,
  String.raw`{"\u006aobId":"1","checks":{"lint":false},`,
  String.raw`{"kind":"st\u0061te`,
  '{"note":"{ not structural }","version":1,',
  '{"checks":{"lint":false} "jobId":"1",',
  '{"checks":[{"lint":false}] "jobId"',
  '{"checks":{"lint":false} "kind":"state",',
  '{"checks":"failed" "jobId":"1",',
  '{"checks":false "jobId":"1",',
  '{"checks":false "kind":"state",',
  String.raw`{"checks":{"lint":false} "\u0076ersion":1,`,
  '{"checks" "jobId":"1",',
  '{"checks" "kind":"state",',
  '```json\n{"version":1,"kind":"state","checks":{"lint":false},\n```',
  '{"kind":"sta',
  '{"kind":"dep',
  '{"kind":"',
  String.raw`{"kind":"\u0073ta\u`,
  '{"kind":"sta\n',
])(
  'withholds older success behind a newer malformed response: %s',
  drivenAdapterIntegrationTests,
  (text) =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      const success = response(intent, host.base);
      const messages = [instruction(intent, request), success];
      const overrides = { status: 'completed' };
      await host.save({ overrides, messages });
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toMatchObject({
        accepted: true,
      });
      const malformed = { role: 'assistant', text };
      await host.save({ overrides, messages: [...messages, malformed] });
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toMatchObject({
        accepted: false,
        responseObserved: true,
        idle: true,
        rejection: { kind: 'invalid-response' },
      });
      await host.save({ overrides, messages: [...messages, malformed, success] });
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toMatchObject({
        accepted: true,
      });
      expect(
        (await host.calls()).filter((c) => ['send', 't3_thread_send'].includes(c.args[1]))
      ).toHaveLength(0);
    })
);
it.each([
  'The delayed command finished; its log included {"version":1.',
  '{"command":"completed",',
  '{"command":"completed","result":{"version":1},',
  '{"command":"completed","result":{"kind":"state"},',
  '{"command":"completed","result":[{"jobId":"1"}],',
  '{"kind":"notification","text":"done",',
  '{"command":"version",',
  '{"command":"jobId",',
  '{"command":"kind",',
  '{"command":"jobId" "result":"version",',
  '```json\n{"command":"completed","result":{"version":1}}\n```',
  '{"kind":"notification',
  '{"kind":"notif',
  '{"kind":"command',
  '{"kind":"stateful',
  String.raw`{"kind":"not\u0069f`,
  String.raw`{"kind":"notif\u00`,
  '{"kind":"notif\n',
  `${JSON.stringify({ command: 'completed', result: '{"version":1}' }).slice(0, -1)},`,
])(
  'retains coherent state after unrelated nonresponse text: %s',
  drivenAdapterIntegrationTests,
  (text) =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      await host.save({
        overrides: { status: 'completed' },
        messages: [
          instruction(intent, request),
          response(intent, host.base),
          { role: 'assistant', text },
        ],
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toMatchObject({
        accepted: true,
      });
    })
);

it(
  'accepts a coherent escaped JSON state at the current clean head',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      const success = response(intent, host.base);
      success.text = success.text
        .replace('"version"', String.raw`"\u0076ersion"`)
        .replace('"kind"', String.raw`"\u006bind"`)
        .replace('"jobId"', String.raw`"\u006aobId"`)
        .replace('"state"', String.raw`"st\u0061te"`);
      await host.save({
        overrides: { status: 'completed' },
        messages: [instruction(intent, request), success],
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toMatchObject({
        accepted: true,
        commit: host.base,
      });
    })
);

it.each([
  { activeRunId: 'active' },
  { status: 'running' },
  { status: 'queued' },
  { pendingRequestCount: 1 },
  { blockedOnThreadWait: true },
  { pendingBackgroundTasks: [{ taskId: 'command', kind: 'command' }] },
  { pullRequests: [{ url: 'https://github.com/rafaeltab/wallpaperdb/pull/999', watching: true }] },
])(
  'requires idle owning activity before accepting state: %j',
  drivenAdapterIntegrationTests,
  (overrides) =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      const messages = [
        { role: 'user', text: `Factory instruction ${intent.id}:0.` },
        {
          role: 'assistant',
          text: JSON.stringify({
            version: 1,
            kind: 'state',
            jobId: intent.id,
            implemented: String(intent.issue),
            base: host.base,
            checked: host.base,
            checks: { format: true, lint: true, tests: true, coverage: true, crap: true },
          }),
        },
      ];
      await host.save({ overrides: { status: 'completed' }, messages });
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toMatchObject({
        accepted: true,
      });
      await host.save({ overrides: { status: 'completed', ...overrides }, messages });
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).not.toMatchObject({
        accepted: true,
      });
      expect(
        (await host.calls()).filter((c) => ['send', 't3_thread_send'].includes(c.args[1]))
      ).toHaveLength(0);
    })
);

it(
  'accepts idle state when activity omits PR enrichment and authoritative watchers are empty',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      const messages = [instruction(intent, request), response(intent, host.base)];
      await host.save({ overrides: { status: 'completed' }, messages });
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toMatchObject({
        accepted: true,
      });
      await host.save({
        overrides: { status: 'completed' },
        messages,
        omitActivityPullRequests: true,
        watcherReplies: {
          'thread-live': { structuredContent: { pullRequests: [], nextCursor: null } },
        },
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toMatchObject({
        accepted: true,
      });
    })
);

it.each([false, true])(
  'checks every authoritative PR page before accepting idle state: watched=%s',
  drivenAdapterIntegrationTests,
  (watching) =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      await host.save({
        overrides: { status: 'completed' },
        messages: [instruction(intent, request), response(intent, host.base)],
        omitActivityPullRequests: true,
        watcherPages: {
          first: { structuredContent: { pullRequests: [{ watching: false }], nextCursor: 'last' } },
          last: { structuredContent: { pullRequests: [{ watching }], nextCursor: null } },
        },
      });
      const observed = await Effect.runPromise(adapter.inspectStage(intent, request));
      if (watching) {
        expect(observed).toMatchObject({ idle: false, waitingForGitHub: true });
        expect(observed?.accepted).not.toBe(true);
      } else expect(observed).toMatchObject({ accepted: true });
      expect((await host.calls()).filter((c) => c.args[1] === 't3_thread_send')).toHaveLength(0);
    })
);

it.each([
  { isError: true },
  { structuredContent: { pullRequests: [] } },
  { structuredContent: { pullRequests: [{}], nextCursor: null } },
  { structuredContent: { pullRequests: null, nextCursor: null } },
  { structuredContent: { pullRequests: [], nextCursor: 'first' } },
])(
  'cannot establish inactivity from unavailable or incomplete watcher metadata: %j',
  drivenAdapterIntegrationTests,
  (reply) =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      await host.save({
        overrides: { status: 'completed' },
        messages: [instruction(intent, request), response(intent, host.base)],
        omitActivityPullRequests: true,
        watcherPages: { first: reply },
      });
      await expect(Effect.runPromise(adapter.inspectStage(intent, request))).rejects.toMatchObject({
        operation: 'inspect-stage',
      });
      expect((await host.calls()).filter((c) => c.args[1] === 't3_thread_send')).toHaveLength(0);
    })
);

it.each([false, true])(
  'resolves omitted watcher metadata for descendants too: watched=%s',
  drivenAdapterIntegrationTests,
  (watching) =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      await host.save({
        overrides: { status: 'completed' },
        messages: [instruction(intent, request), response(intent, host.base)],
        omitActivityPullRequests: true,
        descendants: [
          { threadId: 'child', parentThreadId: 'thread-live' },
          { threadId: 'grandchild', parentThreadId: 'child' },
        ],
        watcherReplies: Object.fromEntries(
          ['thread-live', 'child', 'grandchild'].map((id) => [
            id,
            {
              structuredContent: {
                pullRequests: [{ watching: id === 'grandchild' && watching }],
                nextCursor: null,
              },
            },
          ])
        ),
      });
      const observed = await Effect.runPromise(adapter.inspectStage(intent, request));
      if (watching) expect(observed?.accepted).not.toBe(true);
      else expect(observed).toMatchObject({ accepted: true });
    })
);

it(
  'traverses a completed child to reject an active grandchild and rejects missing inactivity evidence',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      const messages = [
        { role: 'user', text: `Factory instruction ${intent.id}:0.` },
        {
          role: 'assistant',
          text: JSON.stringify({
            version: 1,
            kind: 'state',
            jobId: intent.id,
            implemented: String(intent.issue),
            base: host.base,
            checked: host.base,
            checks: { format: true, lint: true, tests: true, coverage: true, crap: true },
          }),
        },
      ];
      const descendants = [
        { threadId: 'child', parentThreadId: 'thread-live' },
        { threadId: 'grandchild', parentThreadId: 'child' },
      ];
      await host.save({ overrides: { status: 'completed' }, messages, descendants });
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toMatchObject({
        accepted: true,
      });
      await host.save({
        overrides: { status: 'completed' },
        messages,
        descendants,
        descendantSnapshots: { grandchild: { status: 'running' } },
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toBeNull();
      await host.save({
        overrides: { status: 'completed' },
        messages,
        mcpReply: {
          structuredContent: {
            thread: { latestRunId: 'run-1' },
            items: [],
            hasMore: false,
            nextPosition: null,
          },
        },
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toBeNull();
    })
);
it(
  'observes paginated lineage in discovery order until a busy descendant',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      const root = request.threadId;
      await host.save({
        overrides: { status: 'completed' },
        messages: [instruction(intent, request), response(intent, host.base)],
        lineagePages: {
          first: {
            threads: [
              { threadId: root, parentThreadId: null },
              { threadId: 'early-leaf', parentThreadId: 'parent' },
            ],
            nextCursor: 17,
          },
          17: {
            threads: [
              { threadId: 'parent', parentThreadId: root },
              { threadId: 'second-leaf', parentThreadId: 'parent' },
              { threadId: 'sibling', parentThreadId: root },
              { threadId: 'late-leaf', parentThreadId: 'early-leaf' },
            ],
            nextCursor: null,
          },
        },
        descendantSnapshots: {
          parent: { blockedOnThreadWait: true },
          'early-leaf': { status: 'running' },
        },
      });
      const start = (await host.calls()).length;

      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toBeNull();

      const calls = (await host.calls())
        .slice(start)
        .filter(({ binary, args }) => binary === 't3' && args[0] === 'acp-mcp-call');
      const listCalls = calls.filter(({ args }) => args[1] === 't3_thread_list');
      expect(listCalls.map(({ args }) => JSON.parse(args[2]).cursor)).toEqual([undefined, 17]);
      const firstList = calls.indexOf(listCalls[0]);
      const lastList = calls.lastIndexOf(listCalls[1]);
      expect(calls.slice(firstList, lastList + 1)).toEqual(listCalls);
      expect(
        calls
          .slice(lastList + 1)
          .filter(({ args }) => args[1] === 't3_thread_read')
          .map(({ args }) => JSON.parse(args[2]))
          .filter(({ view }) => view === 'activity')
          .map(({ threadId }) => threadId)
      ).toEqual([root, 'parent', 'second-leaf', 'sibling', 'early-leaf']);
    })
);
it.each(['message', 'user_input_request'])(
  'keeps pending %s activity busy even without an active run',
  drivenAdapterIntegrationTests,
  (type) =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      const messages = [instruction(intent, request), response(intent, host.base)];
      await host.save({ overrides: { status: 'completed' }, messages });
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toMatchObject({
        accepted: true,
      });
      await host.save({
        overrides: { status: 'completed' },
        messages,
        activity: [
          {
            itemId: 'pending',
            runId: 'earlier-run',
            type,
            status: 'pending',
            sourceThreadId: 'thread-live',
            visibility: 'local',
            text: 'Queued work or question',
          },
        ],
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toBeNull();
      expect(
        (await host.calls()).filter((c) => ['send', 't3_thread_send'].includes(c.args[1]))
      ).toHaveLength(0);
    })
);

const settledActivityThread = {
  threadId: 'thread-live',
  latestRunId: 'run-1',
  activeRunId: null,
  status: 'completed',
  pendingRequestCount: 0,
  pendingBackgroundTasks: [],
  blockedOnThreadWait: false,
};

function observeIdle(adapter: Fixture['adapter'], threadId: string, runId: string) {
  if (!adapter.isIdle) throw new Error('Missing receipt-independent inactivity observation');
  return Effect.runPromise(adapter.isIdle(threadId, runId));
}

it.each([
  { visibility: 'local', sourceThreadId: 'thread-live', expected: null },
  {
    visibility: 'local',
    sourceThreadId: 'unrelated',
    expected: { idle: false, waitingForGitHub: true },
  },
  {
    visibility: 'inherited',
    sourceThreadId: 'thread-live',
    expected: { idle: false, waitingForGitHub: true },
  },
])(
  'checks $visibility activity from $sourceThreadId after an earlier watched page',
  drivenAdapterIntegrationTests,
  ({ visibility, sourceThreadId, expected }) =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      await host.save({
        overrides: { status: 'completed' },
        messages: [instruction(intent, request), response(intent, host.base)],
        activityPages: [
          {
            thread: { ...settledActivityThread, pullRequests: [{ watching: true }] },
            items: [],
            hasMore: true,
            nextPosition: 0,
          },
          {
            thread: { ...settledActivityThread, pullRequests: [] },
            items: [
              {
                itemId: 'pending',
                runId: 'earlier-run',
                type: 'message',
                status: 'pending',
                text: null,
                visibility,
                sourceThreadId,
              },
            ],
            hasMore: false,
            nextPosition: null,
          },
        ],
      });
      const observed = await Effect.runPromise(adapter.inspectStage(intent, request));
      if (expected === null) expect(observed).toBeNull();
      else expect(observed).toMatchObject(expected);
    })
);

it(
  'reuses an unwatched PR lookup across activity pages that omit enrichment',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async ({ host, adapter, request }) => {
      await host.save({
        activityPages: [
          { thread: settledActivityThread, items: [], hasMore: true, nextPosition: 0 },
          { thread: settledActivityThread, items: [], hasMore: false, nextPosition: null },
        ],
        watcherReplies: {
          'thread-live': { structuredContent: { pullRequests: [], nextCursor: null } },
        },
      });

      const callsBefore = (await host.calls()).length;
      expect(await observeIdle(adapter, request.threadId, 'run-1')).toBe(true);
      const calls = (await host.calls())
        .slice(callsBefore)
        .filter((call) => call.args[0] === 'acp-mcp-call')
        .map((call) => call.args[1]);
      expect(calls).toEqual([
        't3_thread_list',
        't3_thread_read',
        'list_thread_pull_requests',
        't3_thread_read',
      ]);
    })
);

it(
  'requires omitted watcher evidence even after an earlier page reports a wait',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async ({ host, adapter, request }) => {
      await host.save({
        activityPages: [
          {
            thread: { ...settledActivityThread, blockedOnThreadWait: true, pullRequests: [] },
            items: [],
            hasMore: true,
            nextPosition: 0,
          },
          { thread: settledActivityThread, items: [], hasMore: false, nextPosition: null },
        ],
        watcherReplies: { 'thread-live': { isError: true } },
      });
      await expect(observeIdle(adapter, request.threadId, 'run-1')).rejects.toMatchObject({
        operation: 'observe-managed-inactivity',
      });
    })
);

it.each([null, 0, -1])(
  'rejects a later activity page with next position %j',
  drivenAdapterIntegrationTests,
  (nextPosition) =>
    stageFixture(async ({ host, adapter, request }) => {
      const thread = { ...settledActivityThread, pullRequests: [] };
      await host.save({
        activityPages: [
          { thread, items: [], hasMore: true, nextPosition: 0 },
          { thread, items: [], hasMore: true, nextPosition },
        ],
      });
      expect(await observeIdle(adapter, request.threadId, 'run-1')).toBe(false);
      expect((await host.calls()).filter((call) => call.args[1] === 't3_thread_read')).toHaveLength(
        2
      );
    })
);

it(
  'cannot accept a response when the actual instruction has fallen out of retained history',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      await host.save({
        overrides: { status: 'completed' },
        omitInstructionHistory: true,
        messages: [response(intent, host.base)],
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).not.toMatchObject({
        accepted: true,
      });
    })
);
it(
  'ignores unrelated structured command output after a coherent response',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      await host.save({
        overrides: { status: 'completed' },
        messages: [
          instruction(intent, request),
          response(intent, host.base),
          { role: 'assistant', text: JSON.stringify({ command: 'completed' }) },
        ],
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toMatchObject({
        accepted: true,
      });
    })
);
it(
  'leaves a running-to-idle snapshot transition unverified until its completed history is read',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      await host.save({
        overrides: { status: 'running' },
        descendantSnapshots: { 'thread-live': { status: 'completed' } },
        messages: [],
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toBeNull();
      await host.save({
        overrides: { status: 'completed' },
        messages: [instruction(intent, request), response(intent, host.base)],
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toMatchObject({
        accepted: true,
      });
    })
);

it(
  'reports unavailable first publication bindings separately from missing receipts',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      const publication = { ...request, stage: 'publication' as const };
      const explicit = { ...intent, actionId: 'explicit-action' };
      const messages = [instruction(explicit, publication), response(explicit, host.base)];
      await host.save({
        overrides: { status: 'completed', worktreePath: join(host.directory, 'unavailable') },
        messages,
      });
      expect(await Effect.runPromise(adapter.observe(explicit, publication))).toMatchObject({
        kind: 'unverified',
        status: 'completed',
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, publication))).toBeNull();
      await expect(
        Effect.runPromise(adapter.inspectStage(explicit, publication))
      ).rejects.toMatchObject({
        operation: 'inspect-stage-binding',
      });
      await host.save({ overrides: { status: 'completed' }, messages });
      expect(await Effect.runPromise(adapter.inspectStage(explicit, publication))).toMatchObject({
        accepted: true,
      });
    })
);

it(
  'retries settled publication inspection when provider snapshots disagree',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      const publication = { ...request, stage: 'publication' as const };
      const explicit = { ...intent, actionId: 'explicit-action' };
      const old = { status: 'completed', latestRunId: 'run-1', runCount: 1 };
      const current = { ...old, latestRunId: 'run-2', runCount: 2 };
      const messages = [
        instruction(explicit, publication),
        { ...response(explicit, host.base), runId: current.latestRunId },
      ];
      await host.save({ overrides: old, historyOverrides: current, messages });
      expect(await Effect.runPromise(adapter.inspectStage(explicit, publication))).toBeNull();
      await expect(
        Effect.runPromise(adapter.inspectStage(explicit, publication, 'settled-publication'))
      ).rejects.toMatchObject({ operation: 'inspect-stage' });
      await host.save({
        overrides: current,
        recentRuns: [{ runId: current.latestRunId, ordinal: 38, startedAt: null }],
        messages,
      });
      expect(
        await Effect.runPromise(adapter.inspectStage(explicit, publication, 'settled-publication'))
      ).toMatchObject({ accepted: true, runId: current.latestRunId, ordinal: 38 });
    })
);

it.each([{ status: 'running' }, { pendingRequestCount: 1 }])(
  'retries settled publication when the transcript snapshot is unsettled: %j',
  drivenAdapterIntegrationTests,
  (historyOverrides) =>
    publicationFixture(async ({ host, adapter, intent, request, complete }) => {
      await host.save({ ...complete, historyOverrides });

      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toBeNull();
      await expect(
        Effect.runPromise(adapter.inspectStage(intent, request, 'settled-publication'))
      ).rejects.toMatchObject({ operation: 'inspect-stage' });

      await host.save(complete);
      expect(
        await Effect.runPromise(adapter.inspectStage(intent, request, 'settled-publication'))
      ).toMatchObject({ accepted: true });
    })
);

it(
  'keeps a claimed publication unsettled while only its predecessor is visible',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async ({ host, adapter, intent, review }) => {
      const publication = { ...review, stage: 'publication' as const, ordinal: 2 };
      const explicit = { ...intent, actionId: 'explicit-action' };
      await host.save({
        overrides: { status: 'completed', latestRunId: 'run-1', runCount: 1 },
        omitInstructionHistory: true,
        messages: [response(explicit, host.base)],
      });
      await expect(
        Effect.runPromise(adapter.inspectStage(explicit, publication, 'settled-publication'))
      ).rejects.toMatchObject({ operation: 'inspect-stage' });
    })
);

it(
  'distinguishes an unavailable publication instruction from a missing receipt',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      const publication = { ...request, stage: 'publication' as const };
      const explicit = { ...intent, actionId: 'explicit-action' };
      const overrides = { status: 'completed' };
      const inspect = () =>
        Effect.runPromise(adapter.inspectStage(explicit, publication, 'settled-publication'));
      await host.save({
        overrides,
        omitInstructionHistory: true,
        messages: [response(explicit, host.base)],
      });
      await expect(inspect()).rejects.toMatchObject({ operation: 'inspect-stage' });
      await host.save({ overrides, messages: [instruction(explicit, publication)] });
      expect(await inspect()).toMatchObject({
        accepted: false,
        rejection: { kind: 'response-missing' },
      });
      await host.save({
        overrides,
        messages: [instruction(explicit, publication), response(explicit, host.base)],
      });
      expect(await inspect()).toMatchObject({ accepted: true });
    })
);

it(
  'keeps publication evidence unsettled when T3 omits its manual continuation',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      const publication = { ...request, stage: 'publication' as const };
      const explicit = { ...intent, actionId: 'explicit-action' };
      const manual = {
        itemId: 'manual-message',
        position: 10,
        createdBy: 'user',
        creationSource: 'web',
        runId: 'manual-run',
        sourceThreadId: 'thread-live',
        visibility: 'local',
        type: 'user_message',
        status: 'completed',
        text: 'Verify the existing publication',
      };
      const overrides = { status: 'completed', latestRunId: manual.runId, runCount: 2 };
      const receipt = { ...response(explicit, host.base), runId: manual.runId };
      const delivery = instruction(explicit, publication);
      const inspect = () =>
        Effect.runPromise(adapter.inspectStage(explicit, publication, 'settled-publication'));
      await host.save({ overrides, activity: [manual], messages: [delivery, receipt] });
      await expect(inspect()).rejects.toMatchObject({ operation: 'inspect-stage' });
      await host.save({
        overrides,
        activity: [manual],
        messages: [delivery, { role: 'user', runId: manual.runId, text: manual.text }, receipt],
      });
      expect(await inspect()).toMatchObject({ accepted: true, runId: manual.runId });
    })
);
it.each([
  { stage: 'implementation' as const, skill: '$implement' },
  { stage: 'review' as const, skill: '$review-loop' },
  { stage: 'publication' as const, skill: '$publish-pr' },
  { stage: 'babysitting' as const, skill: '$babysit-pr' },
])(
  'reconciles $stage with its own workflow and concrete validation reason',
  drivenAdapterIntegrationTests,
  ({ stage, skill }) =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      await host.save({ overrides: { status: 'completed' } });
      await Effect.runPromise(
        adapter.sendStage(intent, {
          ...request,
          stage,
          index: 1,
          previousRunId: 'run-1',
          ordinal: 2,
          resume: true,
          reconciliation: 'state',
          reconciliationReason: { kind: 'checks-incomplete', checks: ['tests', 'coverage'] },
        })
      );
      const sends = (await host.calls()).filter((c) => c.args[1] === 't3_thread_send');
      expect(sends).toHaveLength(1);
      const message = JSON.parse(sends[0].args[2]).message;
      expect(message).toContain(skill);
      expect(message).toContain('tests, coverage');
      if (stage === 'implementation') {
        expect(message).not.toContain('Inspect and reuse the intended linked PR');
        expect(message).not.toContain('fresh independent Standards, Spec and Defects reviews');
      }
      if (stage === 'review') expect(message).toContain('independent read-only reviewers');
      if (stage === 'publication') expect(message).toContain('If no PR exists');
    })
);

it.each(['completed', 'idle', 'failed', 'interrupted', 'cancelled', 'rolled_back'])(
  'delivers reconciliation from a verified %s owning predecessor',
  drivenAdapterIntegrationTests,
  (status) =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      await host.save({ overrides: { status } });
      await Effect.runPromise(
        adapter.sendStage(intent, {
          ...request,
          index: 1,
          previousRunId: 'run-1',
          ordinal: 2,
          resume: true,
          reconciliation: 'state',
        })
      );
      const sends = (await host.calls()).filter((call) => call.args[1] === 't3_thread_send');
      expect(sends).toHaveLength(1);
      expect(JSON.parse(sends[0].args[2]).threadId).toBe('thread-live');
    })
);

it.each(['prose', 'malformed', 'invalid-version-one', 'legacy', 'supported-negative'] as const)(
  'distinguishes response support after migration: %s',
  drivenAdapterIntegrationTests,
  (kind) =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      const text =
        kind === 'prose'
          ? 'I could not complete the migration.'
          : kind === 'malformed'
            ? '{"version":1,"kind":"state",'
            : kind === 'invalid-version-one'
              ? JSON.stringify({ version: 1, kind: 'state', jobId: intent.id })
              : kind === 'legacy'
                ? JSON.stringify({ jobId: intent.id, outcome: '<TASK>COMPLETE</TASK>' })
                : JSON.stringify({
                    ...state(intent, host.base),
                    checks: { ...state(intent, host.base).checks, tests: false },
                  });
      const migration = { ...request, reconciliation: 'migration' as const };
      await host.save({
        overrides: { status: 'completed' },
        messages: [instruction(intent, migration), { role: 'assistant', text }],
      });
      const evidence = await Effect.runPromise(adapter.inspectStage(intent, migration));
      expect(evidence?.accepted).toBe(false);
      expect(evidence?.migrationRequired).toBe(
        kind === 'legacy' ? true : kind === 'supported-negative' ? false : undefined
      );
    })
);

it(
  'delivers bounded abandonment instructions to the existing agent without claiming successful checks',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      await host.save({ overrides: { status: 'completed' } });
      await Effect.runPromise(
        adapter.sendStage(intent, {
          ...request,
          index: 1,
          previousRunId: 'run-1',
          ordinal: 2,
          resume: true,
          handback: ['758'],
        })
      );
      const sends = (await host.calls()).filter((call) => call.args[1] === 't3_thread_send');
      expect(sends).toHaveLength(1);
      const delivery = JSON.parse(sends[0].args[2]);
      expect(delivery.threadId).toBe('thread-live');
      expect(JSON.stringify(delivery)).toContain('Close only an open PR');
      expect(JSON.stringify(delivery)).toContain('Do not relabel or admit prerequisites');
      expect(JSON.stringify(delivery)).toContain('Planned');
    })
);

it.each(['implementation', 'review', 'publication', 'babysitting'] as const)(
  'translates the exact job-bound dependency list at the %s boundary without accepting completion',
  drivenAdapterIntegrationTests,
  (stage) =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      const current = { ...request, stage };
      const dependencies = ['758', '759'];
      await host.save({
        overrides: { status: 'completed' },
        messages: [
          instruction(intent, current),
          {
            role: 'assistant',
            text: JSON.stringify({
              version: 1,
              kind: 'dependencies',
              jobId: intent.id,
              requireUnimplementedIssues: dependencies,
            }),
          },
        ],
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, current))).toMatchObject({
        dependencies: ['758', '759'],
        accepted: false,
        idle: true,
        stageIndex: current.index,
      });
      await host.save({
        overrides: { status: 'completed' },
        messages: [
          instruction(intent, current),
          {
            role: 'assistant',
            text: JSON.stringify({
              version: 1,
              kind: 'dependencies',
              jobId: 'unrelated-job',
              requireUnimplementedIssues: dependencies,
            }),
          },
        ],
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, current))).not.toMatchObject({
        dependencies: ['758', '759'],
      });
    })
);

async function comparisonCheckout({ adapter, intent }: Fixture) {
  const binding = await Effect.runPromise(adapter.observe(intent));
  if (binding.kind !== 'found') throw new Error('Missing owner');
  const { worktree } = binding;
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', worktree, ...args], { encoding: 'utf8' }).trim();
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  return { git, worktree };
}

async function checkoutAheadOfMain(fixture: Fixture) {
  const { git, worktree } = await comparisonCheckout(fixture);
  const origin = join(fixture.host.directory, 'origin.git');
  execFileSync('git', ['init', '--bare', origin]);
  git('remote', 'add', 'origin', origin);
  await writeFile(join(worktree, 'main.txt'), 'new main');
  git('add', '.');
  git('commit', '-m', 'main advancement');
  const base = git('rev-parse', 'HEAD');
  git('push', 'origin', 'HEAD:refs/heads/main');
  await writeFile(join(worktree, 'issue.txt'), 'issue only');
  git('add', '.');
  git('commit', '-m', 'issue');
  return { git, base, head: git('rev-parse', 'HEAD') };
}

it(
  'accepts an authenticated newer-main comparison at a freshly checked and reviewed head',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async (fixture) => {
      const { host, adapter, intent, request } = fixture;
      const { git, base, head } = await checkoutAheadOfMain(fixture);
      const current = { ...request, stage: 'publication' as const };
      await host.save({
        overrides: { status: 'completed' },
        messages: [
          instruction(intent, current),
          { role: 'assistant', text: JSON.stringify({ ...state(intent, head), base }) },
        ],
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, current))).toMatchObject({
        accepted: true,
        commit: head,
        base,
      });
      for (const change of [
        { base: intent.base },
        { reviewed: intent.base },
        { base: 'f'.repeat(40) },
      ]) {
        await host.save({
          overrides: { status: 'completed' },
          messages: [
            instruction(intent, current),
            {
              role: 'assistant',
              text: JSON.stringify({ ...state(intent, head), base, ...change }),
            },
          ],
        });
        expect(await Effect.runPromise(adapter.inspectStage(intent, current))).not.toMatchObject({
          accepted: true,
        });
      }
      await host.save({
        overrides: { status: 'completed' },
        messages: [
          instruction(intent, current),
          { role: 'assistant', text: JSON.stringify({ ...state(intent, head), base }) },
        ],
      });
      await host.save({
        authenticatedMain: intent.base,
        overrides: { status: 'completed' },
        messages: [
          instruction(intent, current),
          { role: 'assistant', text: JSON.stringify({ ...state(intent, head), base }) },
        ],
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, current))).toMatchObject({
        accepted: false,
        unexpectedBase: true,
      });
      git('push', 'origin', `${intent.base}:refs/heads/main`, '--force');
      expect(await Effect.runPromise(adapter.inspectStage(intent, current))).not.toMatchObject({
        accepted: true,
      });
    })
);

it(
  'rejects a newer authenticated main comparison when the issue diff disappears',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async (fixture) => {
      const { host, adapter, intent, request } = fixture;
      const { git, base, head } = await checkoutAheadOfMain(fixture);
      const current = { ...request, stage: 'publication' as const };
      const inspect = async (commit: string) => {
        await host.save({
          authenticatedMain: base,
          overrides: { status: 'completed' },
          messages: [
            instruction(intent, current),
            { role: 'assistant', text: JSON.stringify({ ...state(intent, commit), base }) },
          ],
        });
        return Effect.runPromise(adapter.inspectStage(intent, current));
      };
      expect(await inspect(head)).toMatchObject({ accepted: true, base, commit: head });

      git('revert', '--no-edit', head);
      const revertedHead = git('rev-parse', 'HEAD');
      expect(git('diff', '--name-only', base, revertedHead)).toBe('');
      expect(await inspect(revertedHead)).toMatchObject({
        accepted: false,
        unexpectedBase: true,
        rejection: { kind: 'comparison-unverified' },
      });
    })
);

it(
  'rejects a reported base with no common ancestor as an unverified comparison',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async (fixture) => {
      const { host, adapter, intent, request } = fixture;
      const { git } = await comparisonCheckout(fixture);
      const head = git('rev-parse', 'HEAD');
      const unrelated = git('commit-tree', git('rev-parse', 'HEAD^{tree}'), '-m', 'unrelated root');
      const current = { ...request, stage: 'publication' as const };
      await host.save({
        overrides: { status: 'completed' },
        messages: [
          instruction(intent, current),
          { role: 'assistant', text: JSON.stringify({ ...state(intent, head), base: unrelated }) },
        ],
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, current))).toMatchObject({
        accepted: false,
        unexpectedBase: true,
        rejection: { kind: 'comparison-unverified' },
      });
    })
);

it(
  'requires manual recovery when rebasing to main omits a prepared unmerged prerequisite',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      const binding = await Effect.runPromise(adapter.observe(intent));
      if (binding.kind !== 'found') throw new Error('Missing owner');
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', binding.worktree, ...args], { encoding: 'utf8' }).trim();
      git('config', 'user.name', 'Test');
      git('config', 'user.email', 'test@example.invalid');
      execFileSync('git', ['init', '--bare', join(host.directory, 'origin.git')]);
      git('remote', 'add', 'origin', join(host.directory, 'origin.git'));
      await writeFile(join(binding.worktree, 'prerequisite.txt'), 'required open code');
      git('add', '.');
      git('commit', '-m', 'prerequisite');
      const prepared = git('rev-parse', 'HEAD');
      await writeFile(join(binding.worktree, 'issue.txt'), 'issue code');
      git('add', '.');
      git('commit', '-m', 'issue');
      git('switch', '--detach', intent.base);
      await writeFile(join(binding.worktree, 'main.txt'), 'main advancement');
      git('add', '.');
      git('commit', '-m', 'main');
      const main = git('rev-parse', 'HEAD');
      git('push', 'origin', 'HEAD:refs/heads/main');
      git('switch', intent.branch);
      git('rebase', '--onto', main, prepared);
      const head = git('rev-parse', 'HEAD');
      const original = { ...intent, base: prepared, prBase: 'prerequisite' };
      await host.save({
        overrides: { status: 'completed' },
        messages: [
          instruction(original, request),
          { role: 'assistant', text: JSON.stringify({ ...state(original, head), base: main }) },
        ],
      });
      expect(await Effect.runPromise(adapter.inspectStage(original, request))).toMatchObject({
        accepted: false,
        unexpectedBase: true,
        commit: head,
      });
      expect(git('ls-tree', '--name-only', head)).toBe('issue.txt\nmain.txt');
    })
);

it.each(['review', 'publication'] as const)(
  'preserves the reconstructed PR target in %s instructions with an accepted comparison',
  drivenAdapterIntegrationTests,
  (stage) =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      await host.save({ overrides: { status: 'completed' } });
      const original = { ...intent, prBase: 'old-parent' };
      for (const acceptedBase of [undefined, host.base]) {
        await Effect.runPromise(
          adapter.sendStage(original, {
            ...request,
            index: acceptedBase ? 7 : 6,
            stage,
            previousRunId: 'run-1',
            acceptedBase,
            comparison: {
              base: host.base,
              prBase: 'reconstructed-parent',
              previousHead: host.base,
            },
          })
        );
        const call = (await host.calls())
          .filter((call) => call.args[1] === 't3_thread_send')
          .at(-1);
        if (!call) throw new Error('Missing stage delivery');
        const message = JSON.parse(call.args[2]).message;
        expect(message).toContain('against PR target reconstructed-parent,');
        expect(message).toContain(`pinned comparison ${host.base}`);
      }
    })
);

it.each([
  { association: 'previous', dirty: false, sends: true },
  { association: 'retained', dirty: false, sends: true },
  { association: 'unbound', dirty: false, sends: false },
  { association: 'retained', dirty: true, sends: false },
])(
  'delivers owned replay CI only from a clean authorized checkout: $association, dirty=$dirty',
  drivenAdapterIntegrationTests,
  ({ association, dirty, sends }) =>
    stageFixture(async ({ host, adapter, intent, review }) => {
      await host.save({ overrides: { status: 'completed' } });
      const binding = await Effect.runPromise(adapter.observe(intent));
      if (binding.kind !== 'found') throw new Error('Missing owner');
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', binding.worktree, ...args], { encoding: 'utf8' }).trim();
      git(
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'Previous issue-only head'
      );
      const head = git('rev-parse', 'HEAD');
      if (dirty) await writeFile(join(binding.worktree, 'uncommitted.txt'), 'uncommitted');
      const delivery = Effect.runPromise(
        adapter.sendStage(intent, {
          ...review,
          stage: 'babysitting',
          comparison: {
            base: host.base,
            prBase: 'main',
            previousHead: association === 'previous' ? head : host.base,
            owningHeads: association === 'retained' ? [head] : undefined,
          },
        })
      );

      if (sends) await expect(delivery).resolves.toBeUndefined();
      else await expect(delivery).rejects.toMatchObject({ operation: 'deliver-stage-uncertain' });
      const deliveries = (await host.calls()).filter((call) =>
        ['send', 't3_thread_send'].includes(call.args[1])
      );
      expect(deliveries).toHaveLength(sends ? 1 : 0);
    })
);

function usageLimitItems(
  runId: string,
  notice = 'five_hour%3A1796698800',
  sourceThreadId = 'thread-live'
) {
  const item = { sourceThreadId, visibility: 'local', runId, text: null };
  return [
    {
      ...item,
      itemId: `turn-item:provider:claudeAgent:native-item:usage-limit%3Aprovider-turn%3Aturn%253A1%3A${notice}`,
      position: 20,
      type: 'system_notice',
      status: 'completed',
      title: 'Claude usage limit reached. This turn is paused until the 5-hour limit resets.',
    },
    {
      ...item,
      itemId: 'turn-item:provider:claudeAgent:native-item:terminal-failure%3Aturn%253A1',
      position: 21,
      type: 'error',
      status: 'failed',
      title: 'Usage limit reached',
    },
  ];
}

it(
  'reports a usage-limited owning run as provider-limited and refuses to send to it',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      await host.save({
        overrides: { status: 'failed' },
        messages: [instruction(intent, request)],
        activity: usageLimitItems('run-1'),
      });
      const observed = await Effect.runPromise(adapter.inspectStage(intent, request));
      expect(observed).toMatchObject({
        idle: false,
        accepted: false,
        providerLimited: { resetAt: 1796698800000 },
      });
      expect(observed?.waitingForGitHub).toBeFalsy();
      // Landing reads still settle: a limit stops sends, not retirement.
      expect(await observeIdle(adapter, request.threadId, 'run-1')).toBe(true);
      await expect(
        Effect.runPromise(
          adapter.sendStage(intent, {
            ...request,
            index: 1,
            previousRunId: 'run-1',
            ordinal: 2,
            resume: true,
            reconciliation: 'state',
          })
        )
      ).rejects.toMatchObject({ operation: 'deliver-stage-uncertain' });
      expect((await host.calls()).filter((c) => c.args[1] === 't3_thread_send')).toHaveLength(0);
    })
);

it.each(['five_hour%3Asoon', 'five_hour', '%E0%A4%A'])(
  'omits an unreadable reset time from a provider limit: %s',
  drivenAdapterIntegrationTests,
  (notice) =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      await host.save({
        overrides: { status: 'failed' },
        messages: [instruction(intent, request)],
        activity: usageLimitItems('run-1', notice),
      });
      const observed = await Effect.runPromise(adapter.inspectStage(intent, request));
      expect(observed).toMatchObject({ idle: false, providerLimited: {} });
      expect(observed?.providerLimited?.resetAt).toBeUndefined();
    })
);

it(
  'reports a usage-limited descendant as provider-limited, ahead of a GitHub wait',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      await host.save({
        overrides: { status: 'completed', pullRequests: [{ url: 'u', watching: true }] },
        messages: [instruction(intent, request), response(intent, host.base)],
        descendants: [{ threadId: 'child', parentThreadId: 'thread-live' }],
        descendantSnapshots: { child: { status: 'failed' } },
        descendantActivity: { child: usageLimitItems('run-1', undefined, 'child') },
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toMatchObject({
        idle: false,
        accepted: false,
        providerLimited: { resetAt: 1796698800000 },
        waitingForGitHub: true,
      });
      expect(await observeIdle(adapter, request.threadId, 'run-1')).toBe(false);
      await expect(
        Effect.runPromise(
          adapter.sendStage(intent, {
            ...request,
            index: 1,
            previousRunId: 'run-1',
            ordinal: 2,
            resume: true,
            maintainerResume: true,
          })
        )
      ).rejects.toMatchObject({ operation: 'deliver-stage-uncertain' });
    })
);

it.each([
  ['an older limited run', usageLimitItems('run-0')],
  [
    'another failure',
    usageLimitItems('run-1').map((item) => ({ ...item, title: 'Provider unavailable' })),
  ],
  [
    'an unfailed usage-limit error item',
    usageLimitItems('run-1').map((item) => ({ ...item, status: 'completed' })),
  ],
])('handles %s as an ordinary run', drivenAdapterIntegrationTests, (_name, activity) =>
  stageFixture(async ({ host, adapter, intent, request }) => {
    await host.save({
      overrides: { status: 'completed' },
      messages: [instruction(intent, request), response(intent, host.base)],
      activity,
    });
    const observed = await Effect.runPromise(adapter.inspectStage(intent, request));
    expect(observed).toMatchObject({ accepted: true, idle: true });
    expect(observed?.providerLimited).toBeUndefined();
  })
);

it.each([
  ['five_hour%3A1796702400', 1796702400000],
  ['five_hour', 1796698800000],
])(
  'reports the latest readable reset across limited owners: child %s',
  drivenAdapterIntegrationTests,
  (notice, resetAt) =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      await host.save({
        overrides: { status: 'failed' },
        messages: [instruction(intent, request)],
        activity: usageLimitItems('run-1'),
        descendants: [{ threadId: 'child', parentThreadId: 'thread-live' }],
        descendantActivity: { child: usageLimitItems('run-1', notice, 'child') },
      });
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toMatchObject({
        providerLimited: { resetAt },
      });
    })
);

it.each([
  ['an unmarked resume', { resume: true }],
  ['a watchdog continuation', { continuation: true }],
  ['a reconciliation', { resume: true, reconciliation: 'state' as const }],
  ['a CI repair', { ciRepair: true, stage: 'babysitting' as const }],
  ['a dependency handback', { resume: true, handback: ['758'] }],
])(
  'never delivers %s to a provider-limited thread',
  drivenAdapterIntegrationTests,
  (_name, change) =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      await host.save({
        overrides: { status: 'failed' },
        messages: [instruction(intent, request)],
        activity: usageLimitItems('run-1'),
      });
      const automatic = { ...request, index: 1, previousRunId: 'run-1', ordinal: 2, ...change };
      await expect(Effect.runPromise(adapter.sendStage(intent, automatic))).rejects.toMatchObject({
        operation: 'deliver-stage-uncertain',
      });
      expect((await host.calls()).filter((c) => c.args[1] === 't3_thread_send')).toHaveLength(0);
    })
);

it.each([
  ['a plain stage', {}],
  ['a retried reconciliation', { reconciliation: 'state' as const }],
  ['a stage after CI repair', { ciRepair: true }],
])(
  'delivers a maintainer Resume of %s to a provider-limited thread',
  drivenAdapterIntegrationTests,
  (_name, carried) =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      await host.save({
        overrides: { status: 'failed' },
        messages: [instruction(intent, request)],
        activity: usageLimitItems('run-1'),
      });
      await Effect.runPromise(
        adapter.sendStage(intent, {
          ...request,
          ...carried,
          index: 1,
          previousRunId: 'run-1',
          ordinal: 2,
          resume: true,
          maintainerResume: true,
        })
      );
      expect((await host.calls()).filter((c) => c.args[1] === 't3_thread_send')).toHaveLength(1);
    })
);

it(
  'accepts the receipt from a T3 limit-resume run without treating the resume as manual work',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      const resumed = 'run-2';
      await host.save({
        overrides: { status: 'completed', latestRunId: resumed, runCount: 2 },
        activity: [
          ...usageLimitItems('run-1'),
          {
            itemId: 'turn-item:message:limit-resume%3Arun-1%3A1796698800000',
            position: 30,
            sourceThreadId: 'thread-live',
            visibility: 'local',
            runId: resumed,
            type: 'user_message',
            status: 'completed',
            createdBy: 'agent',
            creationSource: 'server',
            text: 'Continue where you left off.',
          },
        ],
        messages: [
          instruction(intent, request),
          { role: 'user', runId: resumed, text: 'Continue where you left off.' },
          { ...response(intent, host.base), runId: resumed },
        ],
      });
      expect(await Effect.runPromise(adapter.observe(intent, request))).toMatchObject({
        kind: 'found',
        manual: undefined,
      });
      const observed = await Effect.runPromise(adapter.inspectStage(intent, request));
      expect(observed).toMatchObject({ accepted: true, idle: true, runId: resumed });
      expect(observed?.providerLimited).toBeUndefined();
      expect((await host.calls()).filter((c) => c.args[1] === 't3_thread_send')).toHaveLength(0);
    })
);

it(
  'reads settled publication history from a provider-limited lineage without failing',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      const publication = { ...request, stage: 'publication' as const };
      const explicit = { ...intent, actionId: 'explicit-action' };
      await host.save({
        overrides: { status: 'failed' },
        messages: [instruction(explicit, publication)],
        activity: usageLimitItems('run-1'),
      });
      expect(
        await Effect.runPromise(adapter.inspectStage(explicit, publication, 'settled-publication'))
      ).toMatchObject({ accepted: false, runId: 'run-1', rejection: { kind: 'response-missing' } });
    })
);

it(
  'reports a failed run with another error as idle and unaccepted, not provider-limited',
  drivenAdapterIntegrationTests,
  () =>
    stageFixture(async ({ host, adapter, intent, request }) => {
      await host.save({
        overrides: { status: 'failed' },
        messages: [instruction(intent, request)],
        activity: usageLimitItems('run-1').map((item) => ({
          ...item,
          title: 'Provider unavailable',
        })),
      });
      const observed = await Effect.runPromise(adapter.inspectStage(intent, request));
      expect(observed).toMatchObject({
        idle: true,
        accepted: false,
        rejection: { kind: 'response-missing' },
      });
      expect(observed?.providerLimited).toBeUndefined();
    })
);
