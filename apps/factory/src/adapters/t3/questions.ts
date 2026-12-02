import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { z } from 'zod';
import { command } from '../../platform/index.js';
import type { T3Observations } from './observations.js';
interface Configuration {
  binary: string;
  project: string;
  mcpEndpoint?: string;
  mcpAuthorizationFile?: string;
  observations?: T3Observations;
}
export async function mcpCall(
  config: Configuration,
  tool: string,
  args: object,
  signal?: AbortSignal
) {
  if (
    config.observations &&
    ['t3_thread_read', 't3_thread_configure', 'list_thread_pull_requests'].includes(tool)
  ) {
    const { threadId } = z.object({ threadId: z.string() }).parse(args);
    if (tool === 't3_thread_read') return config.observations.activity(threadId);
    if (tool === 't3_thread_configure') return config.observations.configuration(threadId);
    return config.observations.links(threadId);
  }
  const { endpoint, authorization } = await mcpAuthorization(config, signal);
  const raw = await command(
    config.binary,
    ['acp-mcp-call', tool, JSON.stringify(args)],
    config.project,
    signal,
    {
      T3_ACP_MCP_ENDPOINT: endpoint,
      T3_ACP_MCP_AUTHORIZATION: authorization,
    }
  );
  return mcpResult(raw);
}
export class MissingMcpAuthorization extends Error {}

async function mcpAuthorization(config: Configuration, signal?: AbortSignal) {
  if (!config.mcpEndpoint || !config.mcpAuthorizationFile)
    throw new MissingMcpAuthorization(
      'Structured T3 MCP requires an endpoint and authorization file'
    );
  signal?.throwIfAborted();
  // Check the opened handle. A pipe at this path must not wait for a writer.
  const file = await open(config.mcpAuthorizationFile, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile())
      throw new MissingMcpAuthorization('T3 MCP authorization must be a regular file');
    const authorization = (await file.readFile({ encoding: 'utf8', signal })).trim();
    if (!authorization) throw new MissingMcpAuthorization('T3 MCP authorization file is empty');
    return { endpoint: config.mcpEndpoint, authorization };
  } finally {
    await file.close();
  }
}
function mcpResult(raw: string) {
  const envelope = z
    .object({
      structuredContent: z.unknown().optional(),
      content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
      isError: z.boolean().optional(),
    })
    .parse(JSON.parse(raw));
  if (envelope.isError) throw new Error('T3 MCP request failed');
  return (
    envelope.structuredContent ??
    JSON.parse(envelope.content?.find((item) => item.type === 'text')?.text ?? 'null')
  );
}
const activity = z.object({
  recentRuns: z
    .array(
      z.object({ runId: z.string(), startedAt: z.string().datetime({ offset: true }).nullable() })
    )
    .optional(),
  thread: z.object({ latestRunId: z.string().nullable() }),
  items: z.array(
    z.object({
      itemId: z.string(),
      runId: z.string().nullable(),
      type: z.string(),
      status: z.string(),
      text: z.string().nullable(),
      sourceThreadId: z.string(),
      visibility: z.string(),
      position: z.number().optional(),
      updatedAt: z.string().datetime({ offset: true }).optional(),
      createdBy: z.string().nullable().optional(),
      creationSource: z.string().nullable().optional(),
    })
  ),
  hasMore: z.boolean(),
  nextPosition: z.number().nullable(),
});
export async function pendingQuestion(
  config: Configuration,
  threadId: string,
  expectedRunId: string | null,
  signal?: AbortSignal,
  jobId?: string
) {
  let afterPosition: number | undefined = -1;
  let question: { id: string; text: string; startedAt?: number } | undefined;
  const answeredQuestions: string[] = [];
  const closedQuestions: string[] = [];
  const messages: z.infer<typeof activity>['items'] = [];
  for (;;) {
    const page = activity.parse(
      await mcpCall(
        config,
        't3_thread_read',
        {
          threadId,
          view: 'activity',
          limit: 100,
          runLimit: 1,
          maxCharsPerItem: 16000,
          afterPosition,
        },
        signal
      )
    );
    verifyRun(page, expectedRunId);
    messages.push(...page.items);
    question = questionOnPage(page, threadId) ?? question;
    answeredQuestions.push(...answeredOnPage(page, threadId));
    closedQuestions.push(
      ...page.items
        .filter(
          (item) =>
            item.type === 'user_input_request' &&
            ['completed', 'cancelled'].includes(item.status) &&
            item.sourceThreadId === threadId &&
            item.visibility === 'local'
        )
        .map((item) => item.itemId)
    );
    if (!page.hasMore)
      return {
        question,
        answeredQuestions,
        closedQuestions,
        manual: manualBoundary(messages, threadId, jobId),
        runStartedAt: page.recentRuns?.find((run) => run.runId === expectedRunId)?.startedAt,
      };
    afterPosition = followingPosition(page, afterPosition);
  }
}

function manualBoundary(
  items: z.infer<typeof activity>['items'],
  threadId: string,
  jobId?: string
) {
  const initiating = items
    .filter(
      (item) =>
        item.sourceThreadId === threadId &&
        item.visibility === 'local' &&
        item.type === 'user_message' &&
        (item.createdBy === 'user' ||
          (jobId &&
            item.createdBy === 'agent' &&
            item.creationSource === 'mcp' &&
            item.text?.includes(`Factory instruction ${jobId}:`)))
    )
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .at(-1);
  return initiating?.createdBy === 'user' && initiating.runId
    ? { runId: initiating.runId }
    : undefined;
}

function isCurrentQuestion(
  item: z.infer<typeof activity>['items'][number],
  threadId: string,
  runId: string | null
) {
  return (
    item.type === 'user_input_request' &&
    item.status === 'waiting' &&
    item.sourceThreadId === threadId &&
    item.visibility === 'local' &&
    item.runId === runId
  );
}

function verifyRun(page: z.infer<typeof activity>, expectedRunId: string | null) {
  if (page.thread.latestRunId !== expectedRunId)
    throw new Error('T3 run changed during question observation');
}
function questionOnPage(page: z.infer<typeof activity>, threadId: string) {
  const item = [...page.items]
    .reverse()
    .find((candidate) => isCurrentQuestion(candidate, threadId, page.thread.latestRunId));
  return item
    ? {
        id: item.itemId,
        text: item.text ?? 'Question awaiting an answer in T3',
        ...(item.updatedAt ? { startedAt: Date.parse(item.updatedAt) } : {}),
      }
    : undefined;
}
function followingPosition(page: z.infer<typeof activity>, previous: number | undefined) {
  if (page.nextPosition === null || page.nextPosition === previous)
    throw new Error('T3 activity pagination did not advance');
  return page.nextPosition;
}

function answeredOnPage(page: z.infer<typeof activity>, threadId: string) {
  return page.items
    .filter(
      (item) =>
        item.type === 'user_input_request' &&
        item.status === 'completed' &&
        item.sourceThreadId === threadId &&
        item.visibility === 'local'
    )
    .map((item) => item.itemId);
}
