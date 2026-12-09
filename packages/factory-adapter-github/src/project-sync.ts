import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { records, stateConnection } from '@wallpaperdb/factory-platform';
import { GitHubAdapterError } from './errors.js';

type Read = (args: string[], signal?: AbortSignal) => Promise<unknown>;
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
const projectPage = z.object({
  id: z.string().min(1),
  items: z.object({
    nodes: z.array(
      z.object({
        id: z.string(),
        updatedAt: z.string(),
        isArchived: z.boolean(),
        content: z.object({ __typename: z.string() }).passthrough().nullable(),
      })
    ),
    pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
  }),
});
type ProjectPage = z.infer<typeof projectPage>;
const defaultBranch = z.object({
  defaultBranchRef: z.object({
    name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9/_.-]*$/),
    target: z.object({ oid: z.string().regex(/^[a-f0-9]{40}$/) }),
  }),
});
const response = z.array(
  z.object({
    data: z.object({
      repository: defaultBranch.nullish(),
      user: z.object({ projectV2: projectPage }),
    }),
  })
);

function parseProjectPages(raw: unknown, previousProjectId: string | undefined) {
  const parsed = response.parse(raw);
  const pages = parsed.map((page) => page.data.user.projectV2);
  const branch = parsed[0]?.data.repository?.defaultBranchRef;
  const last = pages.at(-1);
  if (!last || last.items.pageInfo.hasNextPage)
    throw new GitHubAdapterError({ message: 'Incomplete project synchronization' });
  const projectId = pages[0].id;
  if (previousProjectId !== undefined && previousProjectId !== projectId)
    throw new GitHubAdapterError({ message: 'Project synchronization identity changed' });
  return {
    projectId,
    pages,
    defaultBranch: branch ? { name: branch.name, tip: branch.target.oid } : undefined,
  };
}

function parseProjectMember(raw: ProjectPage['items']['nodes'][number]) {
  if (raw.content === null)
    throw new GitHubAdapterError({ message: 'Project item content is unavailable' });
  const linked = ['Issue', 'PullRequest'].includes(raw.content.__typename)
    ? content.parse(raw.content)
    : null;
  const local =
    linked && /^https:\/\/github.com\/rafaeltab\/wallpaperdb\/(issues|pull)\/\d+$/.test(linked.url);
  return member.parse({ ...raw, content: local ? linked : null });
}

function mergeProjectMembers(
  pages: ProjectPage[],
  projectId: string,
  retainedMembers: State['members']
) {
  const members = new Map(retainedMembers.map((item) => [item.id, item]));
  const seen = new Set<string>();
  for (const [offset, { id, items }] of pages.entries()) {
    if (
      id !== projectId ||
      (offset < pages.length - 1 && (!items.pageInfo.hasNextPage || !items.pageInfo.endCursor))
    )
      throw new GitHubAdapterError({ message: 'Invalid project pagination' });
    for (const raw of items.nodes) {
      if (seen.has(raw.id))
        throw new GitHubAdapterError({ message: 'Duplicate project item during pagination' });
      seen.add(raw.id);
      const parsed = parseProjectMember(raw);
      members.set(parsed.id, parsed);
    }
  }
  if (members.size > 5000)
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

function reusableDetail(
  pointer: ProjectMember | undefined,
  cached: ProjectDetail | undefined,
  fresh: boolean
) {
  if (fresh || !pointer || !cached || cached.marker !== detailMarker(pointer)) return undefined;
  // GitHub markers have second precision. Verify an early capture again
  // after the marker settles so a second edit in that second is retained.
  const settledAt =
    Math.max(
      Date.parse(pointer.updatedAt),
      Date.parse(pointer.content?.updatedAt ?? pointer.updatedAt)
    ) + timestampSettlingMs;
  return cached.fetchedAt >= settledAt ? cached : undefined;
}

/** The most issues and pull requests one batched content request names. */
export const contentBatchSize = 20;

export interface ContentRequest {
  readonly kind: 'Issue' | 'PullRequest';
  readonly number: number;
  readonly fields: string;
}

/**
 * Read up to one batch of issues and pull requests in a single uncached request.
 * Results are keyed by `Issue/<number>` or `PullRequest/<number>`; absent content fails.
 */
export async function fetchContentBatch(
  read: Read,
  requests: readonly ContentRequest[],
  signal?: AbortSignal
): Promise<Map<string, unknown>> {
  if (requests.length > contentBatchSize)
    throw new GitHubAdapterError({ message: 'Content batch exceeds supported bound' });
  const result = new Map<string, unknown>();
  if (!requests.length) return result;
  const alias = ({ kind, number }: ContentRequest) => `${kind === 'Issue' ? 'i' : 'p'}${number}`;
  const selection = requests
    .map(
      (request) =>
        `${alias(request)}:${request.kind === 'Issue' ? 'issue' : 'pullRequest'}(number:${request.number}) { ${request.fields} }`
    )
    .join(' ');
  const raw = z
    .object({ data: z.object({ repository: z.record(z.unknown()) }) })
    .parse(
      await read(
        [
          'api',
          'graphql',
          '-f',
          `query=query { repository(owner:"rafaeltab",name:"wallpaperdb") { ${selection} } }`,
        ],
        signal
      )
    );
  for (const request of requests) {
    const value = raw.data.repository[alias(request)];
    if (!value) throw new GitHubAdapterError({ message: 'Missing project content' });
    result.set(`${request.kind}/${request.number}`, value);
  }
  return result;
}

/** A private GitHub transport cache. It cannot authorize planning or execution. */
export function projectSynchronization(options: ProjectSynchronizationOptions = {}) {
  const recordName = options.content
    ? `github-project-sync-v1:${options.content}`
    : 'github-project-sync-v1';
  const typeFilter =
    options.content === 'issues' ? 'is:issue' : options.content === 'pull-requests' ? 'is:pr' : '';
  const contentSelection = [
    options.content !== 'pull-requests' ? '... on Issue { number url state updatedAt }' : '',
    options.content !== 'issues' ? '... on PullRequest { number url state updatedAt }' : '',
  ].join(' ');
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
    begin: async (read: Read, signal: AbortSignal) => {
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
      const { projectId, pages, defaultBranch } = parseProjectPages(
        await read(
          [
            'api',
            'graphql',
            '--paginate',
            '--slurp',
            '-f',
            `query=query($endCursor:String) { repository(owner:"rafaeltab",name:"wallpaperdb") { defaultBranchRef { name target { ... on Commit { oid } } } } user(login:"rafaeltab") { projectV2(number:7) { id items(first:100,after:$endCursor,query:${JSON.stringify(filter)}) { nodes { id updatedAt isArchived content { __typename ${contentSelection} } } pageInfo { hasNextPage endCursor } } } } }`,
          ],
          signal
        ),
        previous?.projectId
      );
      const next: State = {
        format: 1,
        revision: (previous?.revision ?? 0) + 1,
        projectId,
        checkpoint: startedAt,
        indexedAt: full ? startedAt : previous.indexedAt,
        members: mergeProjectMembers(pages, projectId, full ? [] : previous.members),
        details: { ...previous?.details },
      };
      const { contents, pointers } = indexProjectContentsAndPruneDetails(next);
      return {
        members: contents,
        /** The authenticated default branch read with the membership page. */
        defaultBranch,
        hydrate: async (
          kind: 'Issue' | 'PullRequest',
          numbers: readonly number[],
          fields: string,
          fresh = false
        ) => {
          const result = new Map<number, unknown>();
          const pending: number[] = [];
          for (const number of new Set(numbers)) {
            const key = `${kind}/${number}`;
            const cached = reusableDetail(pointers.get(key), next.details[key], fresh);
            if (cached) result.set(number, cached.value);
            else pending.push(number);
          }
          for (let offset = 0; offset < pending.length; offset += contentBatchSize) {
            const batch = pending.slice(offset, offset + contentBatchSize);
            const values = await fetchContentBatch(
              read,
              batch.map((number) => ({ kind, number, fields })),
              signal
            );
            for (const number of batch) {
              const value = values.get(`${kind}/${number}`);
              result.set(number, value);
              const key = `${kind}/${number}`;
              const pointer = pointers.get(key);
              if (pointer && !fresh)
                next.details[key] = {
                  marker: detailMarker(pointer),
                  fetchedAt: startedAt,
                  value,
                };
            }
          }
          return result;
        },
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
