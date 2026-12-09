import { z } from 'zod';
import { combineActivity, ownerActivity, type LineageActivity } from './usage-limit.js';
import { T3AdapterError } from './errors.js';

const thread = z.object({
  threadId: z.string(),
  parentThreadId: z.string().nullable(),
});
const pullRequests = z.array(z.object({ watching: z.boolean() }));
const snapshot = z.object({
  thread: z.object({
    threadId: z.string(),
    latestRunId: z.string().nullable(),
    activeRunId: z.string().nullable(),
    status: z.string(),
    pendingRequestCount: z.number().int().nonnegative(),
    blockedOnThreadWait: z.boolean(),
    pendingBackgroundTasks: z.array(z.unknown()),
    pullRequests: pullRequests.optional(),
  }),
  items: z.array(
    z.object({
      // Usage-limit fields are optional so their absence keeps ordinary inactivity.
      itemId: z.string().default(''),
      status: z.string(),
      sourceThreadId: z.string(),
      visibility: z.string(),
      runId: z.string().nullish(),
      type: z.string().default(''),
      title: z.string().nullish(),
    })
  ),
  hasMore: z.boolean(),
  nextPosition: z.number().nullable(),
});
type ActivityPage = z.infer<typeof snapshot>;

/** A complete supported-system snapshot, including descendants below finished parents.
 * Resolve omitted watcher enrichment through authoritative PR metadata. */
export async function inactiveLineage(
  call: (tool: string, args: object, signal?: AbortSignal) => Promise<unknown>,
  root: string,
  expectedRun: string | null,
  signal?: AbortSignal
): Promise<LineageActivity> {
  const threads: z.infer<typeof thread>[] = [];
  let cursor: number | undefined;
  const cursors = new Set<number>();
  for (;;) {
    const page = z
      .object({ threads: z.array(thread), nextCursor: z.number().nullable() })
      .parse(
        await call(
          't3_thread_list',
          { allProjects: true, includeSubagents: true, limit: 100, cursor },
          signal
        )
      );
    threads.push(...page.threads);
    if (page.nextCursor === null) break;
    if (cursors.has(page.nextCursor))
      throw new T3AdapterError({ message: 'T3 lineage pagination did not advance' });
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  const owners = discoverOwners(threads, root);
  if (!owners) return 'busy';
  let activity: LineageActivity = 'idle';
  for (const owner of owners) {
    const state = await inactiveThread(
      call,
      owner,
      owner === root ? expectedRun : undefined,
      signal
    );
    if (state === 'busy') return 'busy';
    activity = combineActivity(activity, state);
  }
  return activity;
}

function discoverOwners(threads: readonly z.infer<typeof thread>[], root: string) {
  if (!threads.some((t) => t.threadId === root)) return undefined;
  const owners = new Set([root]);
  for (let size = -1; size !== owners.size; ) {
    size = owners.size;
    for (const child of threads)
      if (child.parentThreadId && owners.has(child.parentThreadId)) owners.add(child.threadId);
  }
  return owners;
}

async function inactiveThread(
  call: (tool: string, args: object, signal?: AbortSignal) => Promise<unknown>,
  owner: string,
  expectedRun: string | null | undefined,
  signal?: AbortSignal
): Promise<LineageActivity> {
  let waiting = false;
  let authoritativeWaiting: boolean | undefined;
  let afterPosition = -1;
  const items: ActivityPage['items'] = [];
  for (;;) {
    const parsed = snapshot.safeParse(
      await call(
        't3_thread_read',
        { threadId: owner, view: 'activity', afterPosition, limit: 100, maxCharsPerItem: 1 },
        signal
      )
    );
    if (!parsed.success) return 'busy';
    if (isBusyActivityPage(parsed.data, owner, expectedRun)) return 'busy';
    const { thread, hasMore, nextPosition } = parsed.data;
    items.push(...parsed.data.items);
    if (!thread.pullRequests)
      authoritativeWaiting ??= await watchedPullRequests(call, owner, signal);
    waiting ||= hasWaitingActivity(thread, authoritativeWaiting);
    if (!hasMore) return ownerActivity(items, owner, thread.latestRunId, waiting);
    if (nextPosition === null || nextPosition <= afterPosition) return 'busy';
    afterPosition = nextPosition;
  }
}

function isBusyActivityPage(
  { thread, items }: ActivityPage,
  owner: string,
  expectedRun: string | null | undefined
) {
  return (
    thread.threadId !== owner ||
    (expectedRun !== undefined && thread.latestRunId !== expectedRun) ||
    thread.activeRunId !== null ||
    !['idle', 'completed', 'failed', 'interrupted', 'cancelled', 'rolled_back'].includes(
      thread.status
    ) ||
    thread.pendingRequestCount !== 0 ||
    thread.pendingBackgroundTasks.length > 0 ||
    items.some(
      (item) =>
        item.sourceThreadId === owner &&
        item.visibility === 'local' &&
        ['pending', 'running', 'waiting'].includes(item.status)
    )
  );
}

function hasWaitingActivity(
  thread: ActivityPage['thread'],
  authoritativeWaiting: boolean | undefined
) {
  return (
    thread.blockedOnThreadWait ||
    (thread.pullRequests?.some((pr) => pr.watching) ?? authoritativeWaiting === true)
  );
}

async function watchedPullRequests(
  call: (tool: string, args: object, signal?: AbortSignal) => Promise<unknown>,
  threadId: string,
  signal?: AbortSignal
) {
  let cursor: string | undefined;
  const cursors = new Set<string>();
  for (;;) {
    const page = z
      .object({ pullRequests, nextCursor: z.string().nullable() })
      .parse(await call('list_thread_pull_requests', { threadId, cursor }, signal));
    if (page.pullRequests.some((pr) => pr.watching)) return true;
    if (page.nextCursor === null) return false;
    if (cursors.has(page.nextCursor))
      throw new T3AdapterError({ message: 'T3 PR pagination did not advance' });
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}
