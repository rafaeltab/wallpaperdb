import type { IncomingMessage } from 'node:http';
import { text } from 'node:stream/consumers';
import { Effect } from 'effect';
import { expect } from 'vitest';
import type { OpenSearchGateway } from '../../../src/adapters/opensearch/index.js';
import type { ProjectionChange } from '../../../src/capabilities/projection/index.js';
import { ChangeSignal } from './change-signal.js';
import { json, withControlledSearch } from './controlled-search.js';

/** Stores documents like the search server, and lets a test hold or fail each kind of request. */
export class SearchServer {
  readonly events: string[] = [];
  readonly failing = new Set<string>();
  failedShards = 0;
  private readonly documents = new Map<string, { seqNo: number; source: object }>();
  private readonly received = new ChangeSignal();
  private readonly held = new Map<string, Promise<void>>();

  /** Requests whose name starts with one of these. */
  count(...names: readonly string[]) {
    return this.events.filter((event) => names.some((name) => event.startsWith(name))).length;
  }

  /** Waits until the server received exactly this many of them, answered or not. */
  waitFor(names: string | readonly string[], count: number) {
    const matching = typeof names === 'string' ? [names] : names;
    return this.received.waitUntil(
      () => this.count(...matching) === count,
      () => `${count} of ${matching.join(' and ')}, but it received ${this.count(...matching)}`
    );
  }

  /** Requests whose name starts with this wait until the returned function is called. */
  hold(name: string) {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.held.set(name, held);
    return () => {
      if (this.held.get(name) === held) this.held.delete(name);
      release();
    };
  }

  async respond(request: IncomingMessage): Promise<[object, number]> {
    const body = await text(request);
    const { pathname, searchParams } = new URL(request.url ?? '/', 'http://search');
    const [, index, operation, encoded = ''] = pathname.split('/');
    if (operation === '_refresh')
      return this.reply(`refresh ${index}`, () => ({ _shards: { failed: this.failedShards } }));
    if (operation === '_delete_by_query')
      return this.reply(`remove ${index}`, () => ({ timed_out: false, deleted: 0, failures: [] }));
    const id = decodeURIComponent(encoded);
    const key = `${index}/${id}`;
    if (request.method === 'GET') {
      const stored = this.documents.get(key);
      return this.reply(
        `read ${key}`,
        () => ({
          _index: index,
          _id: id,
          _seq_no: stored?.seqNo,
          _primary_term: 1,
          _source: stored?.source,
        }),
        stored ? 200 : 404
      );
    }
    const refreshes = searchParams.get('refresh') === 'true';
    const [response, status] = await this.reply(
      `${refreshes ? 'write-refresh' : 'write'} ${key}`,
      () => ({ _index: index, _id: id, result: 'updated', _shards: { failed: 0 } })
    );
    if (status !== 200) return [response, status];
    const expected = searchParams.get('if_seq_no');
    if (String(this.documents.get(key)?.seqNo ?? null) !== String(expected))
      return [{ error: { type: 'version_conflict_engine_exception' }, status: 409 }, 409];
    const { utilities: _excluded, ...source } = JSON.parse(body) as { utilities?: object };
    this.documents.set(key, { seqNo: Number(expected ?? -1) + 1, source });
    return [response, status];
  }

  private async reply(name: string, answer: () => object, status = 200): Promise<[object, number]> {
    this.events.push(name);
    this.received.notify();
    const matches = (key: string) => name.startsWith(key);
    await Promise.all([...this.held].filter(([key]) => matches(key)).map(([, held]) => held));
    if ([...this.failing].some(matches))
      return [{ error: { type: 'unavailable' }, status: 503 }, 503];
    return [status === 404 ? { found: false } : answer(), status];
  }
}

export async function withSearchServer(
  use: (server: SearchServer, gateway: OpenSearchGateway) => Promise<void>
) {
  const server = new SearchServer();
  await withControlledSearch(
    (request, response) => {
      server.respond(request).then(
        ([body, status]) => json(response, body, status),
        () => response.destroy()
      );
    },
    (gateway) => use(server, gateway)
  );
}

export function apply(gateway: OpenSearchGateway, change: ProjectionChange) {
  return Effect.runPromise(gateway.projectionStore.apply(change).pipe(Effect.result));
}

export type SearchWriteOutcome = Awaited<ReturnType<typeof apply>>;

const applied = { _tag: 'Success', success: { _tag: 'Applied' } };
const unchanged = { _tag: 'Success', success: { _tag: 'Unchanged' } };
const unavailable = { _tag: 'Failure', failure: { _tag: 'ProjectionUnavailable' } };

export function expectWriteApplied(outcome: SearchWriteOutcome) {
  expect(outcome).toMatchObject(applied);
}

export function expectAllWritesApplied(outcomes: readonly SearchWriteOutcome[]) {
  expect(outcomes).toEqual(outcomes.map(() => expect.objectContaining(applied)));
}

export function expectWriteUnchanged(outcome: SearchWriteOutcome) {
  expect(outcome).toMatchObject(unchanged);
}

export function expectWriteUnavailable(outcome: SearchWriteOutcome) {
  expect(outcome).toMatchObject(unavailable);
}

export function expectWriteSucceeded(outcome: SearchWriteOutcome) {
  expect(outcome).toMatchObject({ _tag: 'Success' });
}
