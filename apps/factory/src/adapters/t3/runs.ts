import { z } from 'zod';
import { mcpCall } from './questions.js';

const ordinal = z.number().int().positive();
export const latestRunFields = {
  latestRunId: z.string().nullable(),
  latestRunOrdinal: ordinal.nullish(),
};

type Thread = { threadId: string } & z.infer<z.ZodObject<typeof latestRunFields>>;
export type ObservedRun = { id: string; ordinal: number };

const runDetails = z.object({
  thread: z.object({ threadId: z.string(), latestRunId: z.string().nullable() }),
  recentRuns: z.array(z.object({ runId: z.string(), ordinal })),
});

export async function readLatestRun(
  config: Parameters<typeof mcpCall>[0],
  thread: Thread,
  signal?: AbortSignal
): Promise<ObservedRun | undefined> {
  const { threadId, latestRunId, latestRunOrdinal } = thread;
  if (!latestRunId) return undefined;
  if (config.observations)
    return latestRunOrdinal == null ? undefined : { id: latestRunId, ordinal: latestRunOrdinal };
  if (!config.mcpEndpoint || !config.mcpAuthorizationFile) return undefined;

  // The CLI summary carries the thread's run count; MCP carries the per-run ordinal.
  const details = runDetails.safeParse(
    await mcpCall(
      config,
      't3_thread_read',
      { threadId, view: 'activity', limit: 1, runLimit: 1, maxCharsPerItem: 1 },
      signal
    )
  );
  if (
    !details.success ||
    details.data.thread.threadId !== threadId ||
    details.data.thread.latestRunId !== latestRunId
  )
    return undefined;
  const run = details.data.recentRuns.find((entry) => entry.runId === latestRunId);
  return run && { id: run.runId, ordinal: run.ordinal };
}
