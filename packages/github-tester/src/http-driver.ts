import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createGitHub } from '@wallpaperdb/github-sdk';
import type {
  Admission,
  GitHubSimulation,
  ProtocolDriver,
  QuotaSnapshot,
  RecordedHttpRequest,
  Refusal,
  RequestOutcome,
} from './contract.js';
import { createGraphqlApi } from './graphql-api.js';
import { UnsupportedByGitHubTester } from './unsupported.js';

interface Reply {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

function quotaHeaders({ quota, scopes }: Admission): Record<string, string> {
  return {
    'x-ratelimit-limit': String(quota.limit),
    'x-ratelimit-remaining': String(quota.remaining),
    'x-ratelimit-reset': String(quota.resetAtSeconds),
    'x-ratelimit-resource': quota.resource,
    'x-ratelimit-used': String(quota.used),
    ...(scopes === null ? {} : { 'x-oauth-scopes': scopes.join(', ') }),
  };
}

function restQuota({ limit, used, remaining, resetAtSeconds }: QuotaSnapshot) {
  return { limit, used, remaining, reset: resetAtSeconds };
}

function refusalBody(status: number, message: string) {
  return { message, documentation_url: 'https://docs.github.com/rest', status: String(status) };
}

function refusalReply({ status, message, facts, graphqlErrorType }: Refusal): Reply {
  return {
    status,
    headers: facts ? quotaHeaders(facts) : {},
    body:
      graphqlErrorType === null
        ? refusalBody(status, message)
        : { errors: [{ type: graphqlErrorType, message }] },
  };
}

function replyTo(outcome: RequestOutcome, body: (admission: Admission) => unknown): Reply {
  if (outcome.kind === 'refused') return refusalReply(outcome.refusal);
  return { status: 200, headers: quotaHeaders(outcome.admission), body: body(outcome.admission) };
}

function createApi(simulation: GitHubSimulation): (request: RecordedHttpRequest) => Reply {
  const graphql = createGraphqlApi(simulation);
  const credentials = `Bearer ${simulation.target.token}`;

  function rateLimitBody() {
    const { resources, rate } = simulation.rateLimit();
    return {
      resources: Object.fromEntries(
        Object.entries(resources).map(([resource, quota]) => [resource, restQuota(quota)])
      ),
      rate: restQuota(rate),
    };
  }

  function route(request: RecordedHttpRequest): Reply {
    const { pathname } = new URL(request.path, 'http://github.invalid');
    if (request.method === 'GET' && pathname === '/rate_limit') {
      return replyTo(simulation.receive('readRateLimit'), rateLimitBody);
    }
    if (request.method === 'POST' && pathname === '/graphql') {
      const query = graphql.read(request.body);
      return replyTo(simulation.receive(query.operation), (admission) =>
        graphql.execute(query, admission)
      );
    }
    throw simulation.unsupported(`${request.method} ${pathname}`);
  }

  return (request) => {
    if (request.headers.authorization !== credentials) {
      return { status: 401, headers: {}, body: refusalBody(401, 'Bad credentials') };
    }
    try {
      return route(request);
    } catch (error) {
      if (!(error instanceof UnsupportedByGitHubTester)) throw error;
      return { status: 501, headers: {}, body: { message: error.message } };
    }
  };
}

function headerValues(headers: NodeJS.Dict<string | string[]>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name, [value].flat().join(', ')])
  );
}

/** Serves the model as GitHub's REST and GraphQL API and reaches it through the real SDK. */
export function httpDriver(): ProtocolDriver {
  return {
    name: 'http',
    async connect(simulation) {
      const received: RecordedHttpRequest[] = [];
      const answer = createApi(simulation);
      const server = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
          const recorded = {
            method: request.method ?? '',
            path: request.url ?? '',
            headers: headerValues(request.headers),
            body: Buffer.concat(chunks).toString('utf8'),
          };
          received.push(recorded);
          const reply = answer(recorded);
          response.writeHead(reply.status, {
            'content-type': 'application/json; charset=utf-8',
            ...reply.headers,
          });
          response.end(JSON.stringify(reply.body));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!isTcpAddress(address)) throw new Error('The simulated GitHub is not listening on TCP');
      const { port } = address;
      const baseUrl = `http://127.0.0.1:${port}`;
      const { owner, repository, project, token } = simulation.target;
      return {
        github: createGitHub({ baseUrl, token, owner, repository, project }),
        http: { baseUrl, token, requests: () => [...received] },
        async close() {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        },
      };
    },
  };
}

function isTcpAddress(address: string | AddressInfo | null): address is AddressInfo {
  return typeof address === 'object' && address !== null;
}
