import { z } from 'zod';
import { command, type Executable } from '@wallpaperdb/factory-platform';
import type { T3Observations } from './observations.js';
import { MissingMcpAuthorization, type McpAuthorization } from './mcp-credential.js';
import { T3AdapterError } from './errors.js';
import { McpToolRejected } from './request-outcome.js';

export { MissingMcpAuthorization };
interface Configuration {
  binary: Executable;
  project: string;
  mcpEndpoint?: string;
  mcpAuthorization?: McpAuthorization;
  observations?: T3Observations;
}
export async function mcpCall(
  config: Configuration,
  tool: string,
  args: object,
  signal?: AbortSignal
) {
  const observed = observedCall(config.observations, tool, args);
  if (observed) return observed.value;
  if (!config.mcpEndpoint || !config.mcpAuthorization)
    throw new MissingMcpAuthorization('Structured T3 MCP requires an endpoint and authorization');
  const credential = config.mcpAuthorization;
  const call = (authorization: string) =>
    command(config.binary, ['acp-mcp-call', tool, JSON.stringify(args)], config.project, signal, {
      T3_ACP_MCP_ENDPOINT: config.mcpEndpoint,
      T3_ACP_MCP_AUTHORIZATION: authorization,
    });
  const authorization = await credential.current(signal);
  let raw: string;
  try {
    raw = await call(authorization);
  } catch (error) {
    if (mcpHttpStatus(error) !== '401') throw error;
    // A revoked or expired session recovers through one reissue before the call fails.
    const replacement = await credential
      .rejected(authorization, signal)
      .catch((reason: unknown) => {
        // A caller that stops waiting does not show that the credential failed.
        if (signal?.aborted) throw reason;
        return undefined;
      });
    if (!replacement) {
      credential.observed(false);
      throw error;
    }
    try {
      raw = await call(replacement);
    } catch (retry) {
      if (mcpHttpStatus(retry) === '401') credential.observed(false);
      throw retry;
    }
  }
  credential.observed(true);
  return mcpResult(raw);
}

/** Reads that the subscription observer answers without an MCP call. */
function observedCall(observations: T3Observations | undefined, tool: string, args: object) {
  // A Map has no inherited keys, so only these exact tool names are answered locally.
  const read = observations && observedReads.get(tool);
  if (!read) return undefined;
  const { threadId } = z.object({ threadId: z.string() }).parse(args);
  return { value: read(observations, threadId) };
}
const observedReads = new Map<string, (observations: T3Observations, threadId: string) => unknown>([
  ['t3_thread_read', (observations, threadId) => observations.activity(threadId)],
  ['t3_thread_configure', (observations, threadId) => observations.configuration(threadId)],
  ['list_thread_pull_requests', (observations, threadId) => observations.links(threadId)],
]);

export function mcpHttpStatus(error: unknown) {
  const stderr = error instanceof Error && 'stderr' in error ? error.stderr : undefined;
  return typeof stderr === 'string'
    ? /T3 Code MCP endpoint responded with HTTP (\d{3})\./.exec(stderr)?.[1]
    : undefined;
}
function mcpResult(raw: string) {
  const envelope = z
    .object({
      structuredContent: z.unknown().optional(),
      content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
      isError: z.boolean().optional(),
    })
    .parse(JSON.parse(raw));
  if (envelope.isError) throw toolRejection(envelope.content);
  return (
    envelope.structuredContent ??
    JSON.parse(envelope.content?.find((item) => item.type === 'text')?.text ?? 'null')
  );
}
/** Keep T3's own verdict: its error code and whether it says nothing was created. */
function toolRejection(content: readonly { type: string; text?: string }[] | undefined) {
  const text = content?.find((item) => item.type === 'text')?.text;
  const verdict = rejectionVerdict.safeParse(optionalJson(text));
  const { code, message } = verdict.success ? verdict.data : {};
  return new McpToolRejected(code, message ?? text);
}
const rejectionVerdict = z.object({
  code: z.string().optional(),
  message: z.string().optional(),
});
function optionalJson(text: string | undefined): unknown {
  try {
    return JSON.parse(text ?? 'null');
  } catch {
    return undefined;
  }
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
    throw new T3AdapterError({ message: 'T3 run changed during question observation' });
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
    throw new T3AdapterError({ message: 'T3 activity pagination did not advance' });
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
