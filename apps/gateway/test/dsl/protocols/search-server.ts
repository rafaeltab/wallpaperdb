import type { IncomingMessage, ServerResponse } from 'node:http';
import { text } from 'node:stream/consumers';
import { Effect, Layer } from 'effect';
import { OpenSearchGateway, openSearchLayer } from '../../../src/adapters/opensearch/index.js';
import type { ProjectionChange } from '../../../src/capabilities/projection/index.js';
import type { SearchIndices } from '../../search-fixture.js';
import { ChangeSignal } from './change-signal.js';
import { json, startSearchEndpoint, withControlledSearch } from './controlled-search.js';
import type { CallOptions, SearchAdapterClient } from './search-client.js';

/** Stores documents like the search server, and lets a test hold or fail each kind of request. */
export class SearchServer {
  readonly events: string[] = [];
  readonly failing = new Set<string>();
  failedShards = 0;
  private readonly documents = new Map<
    string,
    { readonly seqNo: number; readonly source: object; searchable: boolean }
  >();
  private sequence = 0;
  private readonly received = new ChangeSignal();
  private readonly held = new Map<string, Promise<void>>();

  count(...names: readonly string[]) {
    return this.events.filter((event) => names.some((name) => event.startsWith(name))).length;
  }

  documentsIn(index: string): object[] {
    return this.storedIn(index).map((document) => document.source);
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
    const [, index = '', operation, encoded = ''] = pathname.split('/');
    if (operation === '_refresh') return this.refresh(index);
    if (operation === '_delete_by_query') return this.remove(index, body);
    if (operation === '_count')
      return this.reply(`count ${index}`, () => ({ count: this.found(index, body).length }));
    if (operation === '_mget') {
      const { ids } = JSON.parse(body) as { ids: string[] };
      return this.reply(`read-many ${index}`, () => ({
        docs: ids.map((id) => {
          const source = this.documents.get(`${index}/${id}`)?.source;
          return source ? { found: true, _source: source } : { found: false };
        }),
      }));
    }
    const id = decodeURIComponent(encoded);
    if (operation === '_update') return this.update(index, id, body);
    if (request.method === 'GET' && operation === '_doc') return this.readOne(index, id);
    if (request.method === 'DELETE' && operation === '_doc') return this.removeOne(index, id);
    if (operation === '_doc' || operation === '_create')
      return this.write(index, id, body, searchParams, operation === '_create');
    return [
      {
        error: {
          type: 'unsupported_operation',
          reason: `Controlled search server does not support ${request.method} ${pathname}`,
        },
        status: 501,
      },
      501,
    ];
  }

  private async update(index: string, id: string, rawBody: string): Promise<[object, number]> {
    const payload = JSON.parse(rawBody) as {
      upsert?: Record<string, unknown>;
      script?: { params?: { document?: Record<string, unknown> } };
    };
    if (payload.upsert === undefined) {
      return [
        {
          error: {
            type: 'unsupported_operation',
            reason: `Controlled search server does not support POST /${index}/_update/${id}`,
          },
          status: 501,
        },
        501,
      ];
    }
    const document = payload.script?.params?.document ?? payload.upsert;
    const key = `${index}/${id}`;
    return this.reply(`update ${key}`, () => {
      const existing = this.documents.get(key);
      if (existing === undefined) {
        this.documents.set(key, { seqNo: ++this.sequence, source: document, searchable: true });
        return { result: 'created' };
      }
      const nextVersion = typeof document.version === 'number' ? document.version : 0;
      const currentVersion =
        typeof (existing.source as Record<string, unknown>).version === 'number'
          ? ((existing.source as Record<string, unknown>).version as number)
          : 0;
      if (nextVersion > currentVersion) {
        this.documents.set(key, { seqNo: ++this.sequence, source: document, searchable: true });
        return { result: 'updated' };
      }
      return { result: 'noop' };
    });
  }

  private async readOne(index: string, id: string): Promise<[object, number]> {
    const key = `${index}/${id}`;
    const [response, status] = await this.reply(`read ${key}`, () => ({}));
    if (status !== 200) return [response, status];
    const stored = this.documents.get(key);
    if (!stored) return [{ found: false }, 404];
    return [
      {
        _index: index,
        _id: id,
        _seq_no: stored.seqNo,
        _primary_term: 1,
        _source: stored.source,
      },
      200,
    ];
  }

  private async removeOne(index: string, id: string): Promise<[object, number]> {
    const key = `${index}/${id}`;
    const [response, status] = await this.reply(`delete ${key}`, () => ({ result: 'deleted' }));
    if (status !== 200) return [response, status];
    if (!this.documents.delete(key)) return [{ found: false }, 404];
    return [response, status];
  }

  private found(index: string, body: string): string[] {
    const { query } = JSON.parse(body) as { query: { term?: Record<string, unknown> } };
    const [[field, value], ...others] = Object.entries(query.term ?? {});
    if (field === undefined || others.length > 0)
      throw new Error(`The controlled search server can't answer ${body}`);
    return [...this.documents]
      .filter(
        ([key, { searchable, source }]) =>
          key.startsWith(`${index}/`) && searchable && Reflect.get(source, field) === value
      )
      .map(([key]) => key);
  }

  /** A refresh covers the documents that were stored when it started. */
  private async refresh(index: string): Promise<[object, number]> {
    const covered = this.storedIn(index);
    const answer = await this.reply(`refresh ${index}`, () => ({
      _shards: { failed: this.failedShards },
    }));
    if (answer[1] === 200 && this.failedShards === 0)
      for (const document of covered) document.searchable = true;
    return answer;
  }

  private storedIn(index: string) {
    return [...this.documents]
      .filter(([key]) => key.startsWith(`${index}/`))
      .map(([, document]) => document);
  }

  private remove(index: string, body: string) {
    return this.reply(`remove ${index}`, () => {
      const found = this.found(index, body);
      for (const key of found) this.documents.delete(key);
      return { timed_out: false, deleted: found.length, failures: [] };
    });
  }

  private async write(
    index: string,
    id: string,
    body: string,
    options: URLSearchParams,
    createOnly = false
  ): Promise<[object, number]> {
    const key = `${index}/${id}`;
    const refreshes = options.get('refresh') === 'true';
    const [response, status] = await this.reply(
      `${refreshes ? 'write-refresh' : 'write'} ${key}`,
      () => ({ _index: index, _id: id, result: 'updated', _shards: { failed: 0 } })
    );
    if (status !== 200) return [response, status];
    const expected = options.get('if_seq_no');
    const stored = this.documents.get(key);
    const conflicts =
      expected === null
        ? (createOnly || options.get('op_type') === 'create') && stored !== undefined
        : stored?.seqNo !== Number(expected);
    if (conflicts)
      return [{ error: { type: 'version_conflict_engine_exception' }, status: 409 }, 409];
    const { utilities: _excluded, ...source } = JSON.parse(body) as { utilities?: object };
    this.documents.set(key, { seqNo: ++this.sequence, source, searchable: false });
    if (refreshes) for (const document of this.storedIn(index)) document.searchable = true;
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

const answering =
  (server: SearchServer) => (request: IncomingMessage, response: ServerResponse) => {
    server.respond(request).then(
      ([body, status]) => json(response, body, status),
      () => response.destroy()
    );
  };

export async function withSearchServer(
  use: (server: SearchServer, gateway: SearchAdapterClient) => Promise<void>
) {
  const server = new SearchServer();
  await withControlledSearch(answering(server), (gateway) => use(server, gateway));
}

/**
 * A search fixture that stores documents without Docker, for the production adapter to write to. It
 * keeps versions and searchability, but its queries only match one exact field.
 */
export function createControlledSearchFixture(): SearchIndices {
  let endpoint: Awaited<ReturnType<typeof startSearchEndpoint>> | undefined;
  const started = () => {
    if (!endpoint) throw new Error('Await connect() before using the search fixture.');
    return endpoint;
  };
  return {
    async connect() {
      endpoint ??= await startSearchEndpoint(answering(new SearchServer()));
    },
    get options() {
      return started().options;
    },
    index(name) {
      throw new Error(`The controlled search server has no ${name} index`);
    },
    async destroy() {
      await endpoint?.close();
      endpoint = undefined;
    },
  };
}

export function acquireSearchServer() {
  return Effect.gen(function* () {
    const server = new SearchServer();
    const endpoint = yield* Effect.acquireRelease(
      Effect.promise(() => startSearchEndpoint(answering(server))),
      (handle) => Effect.promise(() => handle.close())
    );
    const services = yield* Layer.build(openSearchLayer(endpoint.options).pipe(Layer.orDie));
    const gateway = yield* OpenSearchGateway.pipe(Effect.provide(services));
    return { server, gateway };
  });
}

export function apply(
  gateway: SearchAdapterClient,
  change: ProjectionChange,
  options?: CallOptions
) {
  return Effect.runPromise(gateway.adapter.project.record(change).pipe(Effect.result), options);
}

export type SearchWriteOutcome = Awaited<ReturnType<typeof apply>>;
