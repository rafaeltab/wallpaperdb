import { createServer, type ServerResponse } from 'node:http';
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
} from '../contract.js';
import { UnsupportedByGitHubTester } from '../unsupported.js';
import { createGraphqlApi } from './graphql/graphql-api.js';
import { receiveRequest } from './http-request.js';
import { createRestApi, type RestAnswer } from './rest/rest-api.js';
import { refusalBody } from './rest/rest-pages.js';

interface Reply {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

/** `drop` closes the connection without a reply and `hang` leaves the request unanswered. */
type Response = Reply | 'drop' | 'hang';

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

const restDocumentation = 'https://docs.github.com/rest';

function restQuota({ limit, used, remaining, resetAtSeconds }: QuotaSnapshot) {
  return { limit, used, remaining, reset: resetAtSeconds };
}

function refusalReply(refusal: Refusal): Reply {
  const { status, message, errors, facts, retryAfterSeconds, graphqlErrorType } = refusal;
  return {
    status,
    headers: {
      ...(facts ? quotaHeaders(facts) : {}),
      ...(retryAfterSeconds === null ? {} : { 'retry-after': String(retryAfterSeconds) }),
    },
    body:
      graphqlErrorType === null
        ? refusalBody(status, message, errors, restDocumentation)
        : { errors: [{ type: graphqlErrorType, message }] },
  };
}

type Answered = Extract<RequestOutcome, { kind: 'answered' }>;

function respondTo(outcome: RequestOutcome, answer: (answered: Answered) => RestAnswer): Response {
  switch (outcome.kind) {
    case 'unavailable':
      return 'drop';
    case 'timing-out':
      return 'hang';
    case 'refused':
      return refusalReply(outcome.refusal);
    case 'answered': {
      const { status = 200, headers, body } = answer(outcome);
      return { status, headers: { ...quotaHeaders(outcome.admission), ...headers }, body };
    }
  }
}

function createApi(simulation: GitHubSimulation): (request: RecordedHttpRequest) => Response {
  const graphql = createGraphqlApi(simulation);
  const rest = createRestApi(simulation);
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

  function route(request: RecordedHttpRequest): Response {
    const url = new URL(request.path, `http://${request.headers.host}`);
    const { pathname } = url;
    if (request.method === 'GET' && pathname === '/rate_limit') {
      return respondTo(simulation.receive('readRateLimit'), () => ({ body: rateLimitBody() }));
    }
    if (request.method === 'POST' && pathname === '/graphql') {
      const query = graphql.read(request.body);
      return respondTo(simulation.receive(query.operation, query.cost), (answered) => ({
        body: graphql.execute(query, answered),
      }));
    }
    const listed = rest.read(request.method, url, request.body);
    if (listed) return respondTo(simulation.receive(listed.operation), listed.answer);
    throw simulation.unsupported(`${request.method} ${pathname}`);
  }

  return (request) => {
    if (request.headers.authorization !== credentials) {
      return {
        status: 401,
        headers: {},
        body: refusalBody(401, 'Bad credentials', [], restDocumentation),
      };
    }
    try {
      return route(request);
    } catch (error) {
      if (!(error instanceof UnsupportedByGitHubTester)) throw error;
      return { status: 501, headers: {}, body: { message: error.message } };
    }
  };
}

export interface HttpDriverOptions {
  /**
   * Runs once a request has arrived and before the model answers it, so a scenario can hold the
   * answer or change the model first. `gone` aborts when the client stops waiting. A rejection
   * closes the connection and fails `stop`.
   */
  readonly beforeAnswer?: (request: RecordedHttpRequest, gone: AbortSignal) => Promise<void>;
}

/** Serves the model as GitHub's REST and GraphQL API and reaches it through the real SDK. */
export function httpDriver({ beforeAnswer }: HttpDriverOptions = {}): ProtocolDriver {
  return {
    name: 'http',
    async connect(simulation) {
      const received: RecordedHttpRequest[] = [];
      const answer = createApi(simulation);
      const failures: unknown[] = [];
      async function prepared(request: RecordedHttpRequest, response: ServerResponse) {
        if (!beforeAnswer) return true;
        const gone = new AbortController();
        response.on('close', () => gone.abort());
        try {
          await beforeAnswer(request, gone.signal);
        } catch (error) {
          if (!gone.signal.aborted) failures.push(error);
          return false;
        }
        return !gone.signal.aborted;
      }
      const server = createServer((request, response) => {
        void receiveRequest(request).then(async (recorded) => {
          received.push(recorded);
          if (!(await prepared(recorded, response))) return void request.socket.destroy();
          const reply = answer(recorded);
          if (reply === 'hang') return;
          if (reply === 'drop') return void request.socket.destroy();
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
          if (failures.length > 0)
            throw new AggregateError(failures, 'A request failed before the tester answered it');
        },
      };
    },
  };
}

function isTcpAddress(address: string | AddressInfo | null): address is AddressInfo {
  return typeof address === 'object' && address !== null;
}
