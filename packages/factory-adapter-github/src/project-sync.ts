import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { records, stateConnection } from '@wallpaperdb/factory-platform';
import { GitHubAdapterError } from './errors.js';
import type { IndexedProjectItem } from '@wallpaperdb/github-sdk';
import { answered, type Contents, issueContents, pullRequestContents } from './content-reads.js';
import type { SdkSend } from './sdk-requests.js';

export interface ProjectSynchronizationOptions {
  directory?: string;
  now?: () => number;
  content?: 'issues' | 'pull-requests';
}
const contentFields = {
  number: z.number().int().positive(),
  url: z.string().url(),
  updatedAt: z.string().datetime(),
};
const content = z.discriminatedUnion('__typename', [
  z.object({ ...contentFields, __typename: z.literal('Issue'), state: z.enum(['OPEN', 'CLOSED']) }),
  z.object({
    ...contentFields,
    __typename: z.literal('PullRequest'),
    state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
  }),
]);
const member = z.object({
  id: z.string().min(1),
  updatedAt: z.string().datetime(),
  isArchived: z.boolean(),
  content: content.nullable(),
});
const state = z.object({
  format: z.literal(1),
  revision: z.number().int().nonnegative(),
  projectId: z.string(),
  checkpoint: z.number(),
  indexedAt: z.number(),
  members: z.array(member),
  details: z.record(z.object({ marker: z.string(), fetchedAt: z.number(), value: z.unknown() })),
});
type State = z.infer<typeof state>;
const membershipIntervalMs = 5 * 60_000;
const timestampSettlingMs = 60_000;
const supportedMembers = 5000;
const defaultBranch = z.object({
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9/_.-]*$/),
  oid: z.string().regex(/^[a-f0-9]{40}$/),
});

function parseProjectMember(item: IndexedProjectItem) {
  if (item.content === null)
    throw new GitHubAdapterError({ message: 'Project item content is unavailable' });
  const linked = ['Issue', 'PullRequest'].includes(item.content.__typename)
    ? content.parse(item.content)
    : null;
  const local =
    linked && /^https:\/\/github.com\/rafaeltab\/wallpaperdb\/(issues|pull)\/\d+$/.test(linked.url);
  return member.parse({ ...item, content: local ? linked : null });
}

function mergeProjectMembers(
  items: readonly IndexedProjectItem[],
  retainedMembers: State['members']
) {
  const members = new Map(retainedMembers.map((item) => [item.id, item]));
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.id))
      throw new GitHubAdapterError({ message: 'Duplicate project item during pagination' });
    seen.add(item.id);
    members.set(item.id, parseProjectMember(item));
  }
  if (members.size > supportedMembers)
    throw new GitHubAdapterError({ message: 'Project synchronization exceeds supported bound' });
  return [...members.values()];
}

function indexProjectContentsAndPruneDetails({ members, details }: State) {
  const contents: z.infer<typeof content>[] = [];
  const pointers = new Map<string, z.infer<typeof member>>();
  for (const item of members) {
    if (!item.content) continue;
    const key = `${item.content.__typename}/${item.content.number}`;
    if (pointers.has(key))
      throw new GitHubAdapterError({ message: 'Duplicate project content identity' });
    pointers.set(key, item);
    contents.push(item.content);
  }
  for (const key of Object.keys(details)) if (!pointers.has(key)) delete details[key];
  return { contents, pointers };
}

type ProjectMember = State['members'][number];
type ProjectDetail = State['details'][string];

function detailMarker(pointer: ProjectMember) {
  return JSON.stringify([pointer.id, pointer.updatedAt, pointer.content?.updatedAt]);
}

function reusableDetail(pointer: ProjectMember | undefined, cached: ProjectDetail | undefined) {
  if (!pointer || !cached || cached.marker !== detailMarker(pointer)) return undefined;
  // GitHub markers have second precision. Verify an early capture again
  // after the marker settles so a second edit in that second is retained.
  const settledAt =
    Math.max(
      Date.parse(pointer.updatedAt),
      Date.parse(pointer.content?.updatedAt ?? pointer.updatedAt)
    ) + timestampSettlingMs;
  return cached.fetchedAt >= settledAt ? cached : undefined;
}

interface Details {
  readonly number: number;
  readonly title: string;
  readonly updatedAt: string;
  readonly url: string;
}
const details = { number: z.number(), title: z.string(), updatedAt: z.string(), url: z.string() };
const issueDetails = z.object({ ...details, body: z.string(), state: z.enum(['OPEN', 'CLOSED']) });
const pullRequestDetails = z.object({ ...details, isDraft: z.boolean() });
const issueDetailFields = ['body', 'number', 'state', 'title', 'updatedAt', 'url'] as const;
const pullRequestDetailFields = ['isDraft', 'number', 'title', 'updatedAt', 'url'] as const;

/** A private GitHub transport cache. It cannot authorize planning or execution. */
export function projectSynchronization(options: ProjectSynchronizationOptions = {}) {
  const recordName = options.content
    ? `github-project-sync-v1:${options.content}`
    : 'github-project-sync-v1';
  const typeFilter =
    options.content === 'issues' ? 'is:issue' : options.content === 'pull-requests' ? 'is:pr' : '';
  const contents = (
    { issues: ['Issue'], 'pull-requests': ['PullRequest'], all: ['Issue', 'PullRequest'] } as const
  )[options.content ?? 'all'];
  let memory: State | undefined;
  const load = () =>
    options.directory
      ? stateConnection(options.directory, (db, namespace) => {
          const value = db
            .select()
            .from(records)
            .where(and(eq(records.namespace, namespace), eq(records.name, recordName)))
            .get()?.value;
          return value === undefined ? undefined : state.parse(value);
        })
      : memory;
  return {
    begin: async (send: SdkSend, signal: AbortSignal) => {
      const previous = load();
      const startedAt = (options.now ?? Date.now)();
      const full =
        !previous ||
        startedAt < previous.checkpoint ||
        startedAt - previous.indexedAt >= membershipIntervalMs;
      // The public API's updated filter accepts absolute days, not ISO timestamps.
      // Include the preceding day for index lag and timestamp boundaries.
      const updatedFilter = full
        ? ''
        : `updated:>=${new Date(previous.checkpoint - 86_400_000).toISOString().slice(0, 10)}`;
      const filter = [typeFilter, updatedFilter].filter(Boolean).join(' ');
      const index = answered(
        await send(
          'readProjectIndex',
          // One more than supported, so that a larger Project fails without reading all of it.
          (read, sent) => read({ ...sent, query: filter, contents, limit: supportedMembers + 1 }),
          { signal }
        )
      );
      const { projectId, items } = index;
      if (previous && previous.projectId !== projectId)
        throw new GitHubAdapterError({ message: 'Project synchronization identity changed' });
      const branch = defaultBranch.parse(index.defaultBranch);
      const next: State = {
        format: 1,
        revision: (previous?.revision ?? 0) + 1,
        projectId,
        checkpoint: startedAt,
        indexedAt: full ? startedAt : previous.indexedAt,
        members: mergeProjectMembers(items, full ? [] : previous.members),
        details: { ...previous?.details },
      };
      const { contents: members, pointers } = indexProjectContentsAndPruneDetails(next);
      const retained = async <Value extends Details>(
        kind: 'Issue' | 'PullRequest',
        numbers: readonly number[],
        schema: z.ZodType<Value>,
        read: (pending: readonly number[]) => Promise<Contents<Value>>
      ): Promise<Contents<Value>> => {
        const found = new Map<number, Value | Error>();
        for (const number of numbers) {
          const key = `${kind}/${number}`;
          const cached = reusableDetail(pointers.get(key), next.details[key]);
          const value = cached && schema.safeParse(cached.value).data;
          if (value) found.set(number, value);
        }
        for (const [number, value] of await read(numbers.filter((n) => !found.has(n)))) {
          found.set(number, value);
          const key = `${kind}/${number}`;
          const pointer = pointers.get(key);
          if (pointer && !(value instanceof Error))
            next.details[key] = {
              marker: detailMarker(pointer),
              fetchedAt: startedAt,
              value: { __typename: kind, ...value },
            };
        }
        return found;
      };
      return {
        members,
        /** The authenticated default branch read with the membership page. */
        defaultBranch: { name: branch.name, tip: branch.oid },
        issueDetails: (numbers: readonly number[]) =>
          retained('Issue', numbers, issueDetails, (pending) =>
            issueContents(send, pending, { fields: issueDetailFields }, signal)
          ),
        pullRequestDetails: (numbers: readonly number[]) =>
          retained('PullRequest', numbers, pullRequestDetails, (pending) =>
            pullRequestContents(send, pending, pullRequestDetailFields, signal)
          ),
        commit: () => {
          if (options.directory)
            stateConnection(options.directory, (db, namespace) =>
              db.transaction(
                (tx) => {
                  const existing = tx
                    .select()
                    .from(records)
                    .where(and(eq(records.namespace, namespace), eq(records.name, recordName)))
                    .get()?.value;
                  if (
                    (existing === undefined ? undefined : state.parse(existing).revision) !==
                    previous?.revision
                  )
                    throw new GitHubAdapterError({
                      message: 'Project synchronization publication conflict',
                    });
                  tx.insert(records)
                    .values({ namespace, name: recordName, value: next })
                    .onConflictDoUpdate({
                      target: [records.namespace, records.name],
                      set: { value: next },
                    })
                    .run();
                },
                { behavior: 'immediate' }
              )
            );
          else {
            if (memory?.revision !== previous?.revision)
              throw new GitHubAdapterError({
                message: 'Project synchronization publication conflict',
              });
            memory = next;
          }
        },
      };
    },
  };
}
