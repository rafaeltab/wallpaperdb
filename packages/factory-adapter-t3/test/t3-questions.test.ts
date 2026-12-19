import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { fileMcpAuthorization, t3Execution } from '../src/index.js';
import type { Intent } from '@wallpaperdb/factory-capabilities/job';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures';
import { mainTip } from './fixtures/main-tip.js';

it(
  'reads current structured questions, excluding historical and inherited questions',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      const { writeFile } = await import('node:fs/promises');
      const authorizationFile = `${host.directory}/authorization`;
      await writeFile(authorizationFile, 'Bearer controlled-protocol');
      const adapter = t3Execution({
        readMainTip: mainTip(host),
        ...host.mcp,
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
        mcpEndpoint: 'http://127.0.0.1:1/mcp',
        mcpAuthorization: fileMcpAuthorization(authorizationFile),
      });
      const intent: Intent = {
        id: 'questions',
        issue: 579,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/579',
        base: host.base,
        context: 'Only 579',
        branch: 'factory/questions',
        createdAt: 100,
        expectedStage: 'implementation',
      };
      await Effect.runPromise(adapter.launch(intent));
      const question = {
        itemId: 'question-1',
        updatedAt: '2026-11-20T12:00:00.000Z',
        runId: 'run-1',
        type: 'user_input_request',
        status: 'waiting',
        text: 'Choose the approved option?',
        sourceThreadId: 'thread-live',
        visibility: 'local',
      };
      await host.save({
        activity: [question],
        overrides: { pendingRequestCount: 1, status: 'running' },
      });
      expect(await Effect.runPromise(adapter.observe(intent))).toMatchObject({
        question: {
          id: 'question-1',
          text: 'Choose the approved option?',
          startedAt: Date.parse('2026-11-20T12:00:00.000Z'),
        },
      });
      for (const change of [
        { runId: 'old-run' },
        { sourceThreadId: 'other-thread' },
        { visibility: 'inherited' },
        { status: 'completed' },
        { status: 'cancelled' },
        { type: 'approval_request' },
      ]) {
        await host.save({ activity: [{ ...question, ...change }] });
        const observed = await Effect.runPromise(adapter.observe(intent));
        expect(observed).not.toHaveProperty('question', expect.anything());
        if (change.status === 'completed' || change.status === 'cancelled')
          expect(observed).toMatchObject({ closedQuestions: ['question-1'] });
      }
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);
async function questionProtocol(
  check: (fixture: {
    host: Awaited<ReturnType<typeof protocol>>;
    adapter: ReturnType<typeof t3Execution>;
    intent: Intent;
  }) => Promise<void>
) {
  const host = await protocol();
  const previous = process.env.FACTORY_FIXTURE;
  process.env.FACTORY_FIXTURE = host.configFile;
  try {
    const { writeFile } = await import('node:fs/promises');
    const authorization = `${host.directory}/authorization`;
    await writeFile(authorization, 'Bearer controlled-protocol');
    const adapter = t3Execution({
      readMainTip: mainTip(host),
      ...host.mcp,
      binary: host.binary,
      project: host.repository,
      projectId: 'project-id',
      mcpEndpoint: 'http://127.0.0.1:1/mcp',
      mcpAuthorization: fileMcpAuthorization(authorization),
    });
    const intent: Intent = {
      id: 'protocol',
      issue: 579,
      issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/579',
      base: host.base,
      context: 'Only 579',
      branch: 'factory/protocol',
      createdAt: 100,
      expectedStage: 'implementation',
    };
    await Effect.runPromise(adapter.launch(intent));
    await check({ host, adapter, intent });
  } finally {
    if (previous === undefined) delete process.env.FACTORY_FIXTURE;
    else process.env.FACTORY_FIXTURE = previous;
    await host.cleanup();
  }
}
it(
  'distinguishes manual instructions from notifications and later factory-owned delivery using native provenance',
  drivenAdapterIntegrationTests,
  () =>
    questionProtocol(async ({ host, adapter, intent }) => {
      const manual = {
        itemId: 'manual',
        position: 10,
        runId: 'run-1',
        createdBy: 'user',
        creationSource: 'web',
        sourceThreadId: 'thread-live',
        visibility: 'local',
        type: 'user_message',
        status: 'completed',
        text: 'Please continue',
      };
      const notification = {
        ...manual,
        itemId: 'notice',
        position: 11,
        createdBy: 'system',
        creationSource: 'mcp',
      };
      await host.save({ activity: [notification, manual] });
      expect(await Effect.runPromise(adapter.observe(intent))).toMatchObject({
        manual: { runId: 'run-1' },
      });
      await host.save({
        activity: [
          manual,
          {
            ...notification,
            itemId: 'factory',
            position: 12,
            createdBy: 'agent',
            text: `Factory instruction ${intent.id}:8.`,
          },
        ],
      });
      expect(await Effect.runPromise(adapter.observe(intent))).not.toHaveProperty('manual.runId');
      await host.save({ activity: [{ ...manual, sourceThreadId: 'unrelated' }] });
      expect(await Effect.runPromise(adapter.observe(intent))).not.toHaveProperty('manual.runId');
    })
);

it('reads a question on a later native MCP activity page', drivenAdapterIntegrationTests, () =>
  questionProtocol(async ({ host, adapter, intent }) => {
    await host.save({
      activityPages: [
        { thread: { latestRunId: 'run-1' }, items: [], hasMore: true, nextPosition: 0 },
        {
          thread: { latestRunId: 'run-1' },
          items: [
            {
              itemId: 'q-page-2',
              runId: 'run-1',
              sourceThreadId: 'thread-live',
              visibility: 'local',
              type: 'user_input_request',
              status: 'waiting',
              text: 'Later question',
            },
          ],
          hasMore: false,
          nextPosition: null,
        },
      ],
    });
    expect(await Effect.runPromise(adapter.observe(intent))).toMatchObject({
      question: { id: 'q-page-2', text: 'Later question' },
    });
  })
);
it(
  'waits for the owning ordinal before reporting a pending question as actionable',
  drivenAdapterIntegrationTests,
  () =>
    questionProtocol(async ({ host, adapter, intent }) => {
      const activity = [
        {
          itemId: 'q',
          runId: 'run-1',
          sourceThreadId: 'thread-live',
          visibility: 'local',
          type: 'user_input_request',
          status: 'waiting',
          text: 'Choose?',
        },
      ];
      const overrides = { status: 'waiting', pendingRequestCount: 1 };
      await host.save({ overrides, activity, recentRuns: [] });
      expect(await Effect.runPromise(adapter.observe(intent))).toMatchObject({
        kind: 'unverified',
        threadId: 'thread-live',
        ownershipVerified: true,
      });
      await host.save({
        overrides,
        activity,
        recentRuns: [{ runId: 'run-1', ordinal: 38, startedAt: null }],
      });
      expect(await Effect.runPromise(adapter.observe(intent))).toMatchObject({
        kind: 'found',
        run: { id: 'run-1', ordinal: 38 },
        question: { id: 'q', text: 'Choose?' },
      });
    })
);
it(
  'finds the shell-declared run below a hidden higher ordinal',
  drivenAdapterIntegrationTests,
  () =>
    questionProtocol(async ({ host, adapter, intent }) => {
      await host.save({
        overrides: { status: 'completed', runCount: 3 },
        recentRuns: [
          { runId: 'hidden-compaction', ordinal: 38, startedAt: null },
          { runId: 'run-1', ordinal: 37, startedAt: null },
        ],
      });
      expect(await Effect.runPromise(adapter.observe(intent))).toMatchObject({
        kind: 'found',
        run: { id: 'run-1', ordinal: 37 },
      });
    })
);
it(
  'reports malformed provider ordinals as unavailable observations',
  drivenAdapterIntegrationTests,
  () =>
    questionProtocol(async ({ host, adapter, intent }) => {
      await host.save({ recentRuns: [{ runId: 'run-1', ordinal: '38', startedAt: null }] });
      await expect(Effect.runPromise(adapter.observe(intent))).rejects.toMatchObject({
        _tag: 'Unavailable',
        operation: 'observe',
      });
    })
);
it(
  'decodes native MCP text envelopes when structured content is absent',
  drivenAdapterIntegrationTests,
  () =>
    questionProtocol(async ({ host, adapter, intent }) => {
      await host.save({
        mcpReply: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                thread: { threadId: 'thread-live', latestRunId: 'run-1' },
                recentRuns: [{ runId: 'run-1', ordinal: 1, startedAt: null }],
                items: [],
                hasMore: false,
                nextPosition: null,
              }),
            },
          ],
        },
      });
      expect(await Effect.runPromise(adapter.observe(intent))).toMatchObject({
        kind: 'found',
        run: { id: 'run-1', ordinal: 1 },
      });
    })
);
it.each([{ isError: true }, { content: [] }, { content: [{ type: 'text', text: '{invalid' }] }])(
  'fails safely on unusable native MCP response %j',
  drivenAdapterIntegrationTests,
  (mcpReply) =>
    questionProtocol(async ({ host, adapter, intent }) => {
      await host.save({ mcpReply });
      await expect(Effect.runPromise(adapter.observe(intent))).rejects.toMatchObject({
        _tag: 'Unavailable',
        operation: 'observe',
      });
    })
);
it.each([null, 0])(
  'rejects non-advancing native activity pagination %j',
  drivenAdapterIntegrationTests,
  (nextPosition) =>
    questionProtocol(async ({ host, adapter, intent }) => {
      const page = { thread: { latestRunId: 'run-1' }, items: [], hasMore: true, nextPosition };
      await host.save({ activityPages: [page, page] });
      await expect(Effect.runPromise(adapter.observe(intent))).rejects.toMatchObject({
        _tag: 'Unavailable',
      });
    })
);
it.each([
  ['completed', ['q']],
  ['cancelled', []],
  ['waiting', []],
] as const)(
  'distinguishes %s questions from observed answers',
  drivenAdapterIntegrationTests,
  (status, answeredQuestions) =>
    questionProtocol(async ({ host, adapter, intent }) => {
      await host.save({
        activity: [
          {
            itemId: 'q',
            runId: 'run-1',
            sourceThreadId: 'thread-live',
            visibility: 'local',
            type: 'user_input_request',
            status,
            text: 'Choose?',
          },
        ],
      });
      expect(await Effect.runPromise(adapter.observe(intent))).toMatchObject({ answeredQuestions });
    })
);
it(
  'targets cancellation to its owning thread with a stable job-specific native request key',
  drivenAdapterIntegrationTests,
  () =>
    questionProtocol(async ({ host, adapter, intent }) => {
      await Effect.runPromise(adapter.interrupt(intent, 'thread-live'));
      await Effect.runPromise(adapter.interrupt(intent, 'thread-live'));
      const calls = (await host.calls()).filter(
        (call) => call.args[0] === 'acp-mcp-call' && call.args[1] === 't3_thread_interrupt'
      );
      expect(calls.map((call) => JSON.parse(call.args[2]))).toEqual([
        {
          threadId: 'thread-live',
          clientRequestId: 'protocol:cancel',
          reason: 'Explicit factory cancellation',
        },
        {
          threadId: 'thread-live',
          clientRequestId: 'protocol:cancel',
          reason: 'Explicit factory cancellation',
        },
      ]);
    })
);
