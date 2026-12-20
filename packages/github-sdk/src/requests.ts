import { z } from 'zod';
import { reportsIncompleteRead } from './connections.js';
import type {
  CallOptions,
  GitHubFailure,
  GitHubResult,
  GraphqlErrorDetail,
  ResponseFacts,
} from './contract.js';
import { graphqlError, graphqlFailureOf, refusalOf } from './failures.js';
import type { Page } from './pagination.js';
import { noResponseFacts, responseFacts } from './response-facts.js';
import {
  type CallScope,
  type Exchange,
  startCall,
  type Transport,
  type TransportRequest,
} from './transport.js';

/** Decodes untrusted response data into the value an operation returns. */
export type Decoder<Value> = z.ZodType<Value, z.ZodTypeDef, unknown>;

type Answer = Extract<Exchange, { answered: true }>;
type Body = { readonly value: unknown } | { readonly failure: GitHubFailure };

const graphqlEnvelope = z.object({
  data: z.unknown().optional(),
  errors: z.array(graphqlError).optional(),
});
const costedData = z.object({
  rateLimit: z.object({ cost: z.number().int().nonnegative() }),
});

function failed<Value>(failure: GitHubFailure, facts: ResponseFacts): GitHubResult<Value> {
  return { ok: false, failure, ...facts };
}

function unanswered<Value>(exchange: Exclude<Exchange, Answer>): GitHubResult<Value> {
  return failed(
    exchange.failure,
    exchange.headers ? responseFacts(exchange.headers) : noResponseFacts
  );
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function malformed(detail: string): GitHubFailure {
  return { kind: 'malformed-response', message: detail };
}

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join('.') || '<response>'}: ${issue.message}`)
    .join('; ');
}

export function undecodable(error: z.ZodError): GitHubFailure {
  const kind = error.issues.every(reportsIncompleteRead) ? 'incomplete-read' : 'malformed-response';
  return { kind, message: describeIssues(error) };
}

function decode<Value>(
  schema: Decoder<Value>,
  value: unknown,
  facts: ResponseFacts
): GitHubResult<Value> {
  const decoded = schema.safeParse(value);
  if (!decoded.success) return failed(undecodable(decoded.error), facts);
  return { ok: true, value: decoded.data, ...facts };
}

function readBody(answer: Answer): Body {
  const value = parseJson(answer.text);
  if (answer.status >= 200 && answer.status < 300) {
    return value === undefined
      ? { failure: malformed('The response body is not JSON') }
      : { value };
  }
  return { failure: refusalOf(answer.status, answer.headers, value) };
}

function graphqlCost(data: unknown): number | null {
  const costed = costedData.safeParse(data);
  return costed.success ? costed.data.rateLimit.cost : null;
}

/** GitHub announces a further page of a REST list in the `link` header of the page before it. */
function announcesNextPage(headers: Headers): boolean {
  return /<[^>]*>;\s*rel="next"/.test(headers.get('link') ?? '');
}

function decodeRest<Value>(answer: Answer, schema: Decoder<Value>): GitHubResult<Value> {
  const facts = responseFacts(answer.headers);
  const body = readBody(answer);
  if ('failure' in body) return failed(body.failure, facts);
  return decode(schema, body.value, facts);
}

function decodeGraphql<Value>(
  answer: Answer,
  schema: Decoder<Value>,
  expects: (error: GraphqlErrorDetail) => boolean
): GitHubResult<Value> {
  const body = readBody(answer);
  if ('failure' in body) return failed(body.failure, responseFacts(answer.headers));
  const envelope = graphqlEnvelope.safeParse(body.value);
  if (!envelope.success) {
    return failed(malformed(describeIssues(envelope.error)), responseFacts(answer.headers));
  }
  const facts = responseFacts(answer.headers, graphqlCost(envelope.data.data));
  const errors = envelope.data.errors ?? [];
  if (errors.some((error) => !expects(error))) {
    return failed(graphqlFailureOf(answer.status, answer.headers, errors), facts);
  }
  return decode(schema, envelope.data.data, facts);
}

/** A call that makes several requests passes the scope it started to each of them. */
type RequestOptions = CallOptions | CallScope;

export interface Requests {
  rest<Value>(
    request: TransportRequest,
    schema: Decoder<Value>,
    options: RequestOptions
  ): Promise<GitHubResult<Value>>;
  restPage<Read extends { readonly entries: readonly unknown[] }>(
    path: string,
    page: { readonly number: number; readonly size: number },
    schema: Decoder<Read>,
    options: RequestOptions
  ): Promise<GitHubResult<Read & Page<Read['entries'][number], number>>>;
  /**
   * The document must select `rateLimit { cost }` for the result to report its query cost. An error
   * the operation `expects` does not fail the read: the schema reads its outcome from the data.
   */
  graphql<Value>(
    document: string,
    variables: Readonly<Record<string, unknown>>,
    schema: Decoder<Value>,
    options: RequestOptions,
    expects?: (error: GraphqlErrorDetail) => boolean
  ): Promise<GitHubResult<Value>>;
}

export function createRequests(transport: Transport): Requests {
  function report<Value>(call: CallScope, result: GitHubResult<Value>): GitHubResult<Value> {
    call.onAnswer?.({ quota: result.quota, scopes: result.scopes });
    return result;
  }

  return {
    async rest(request, schema, options) {
      const call = startCall(options);
      const exchange = await transport(request, call);
      if (!exchange.answered) return unanswered(exchange);
      return report(call, decodeRest(exchange, schema));
    },

    async restPage(path, { number, size }, schema, options) {
      const paged = `${path}${path.includes('?') ? '&' : '?'}per_page=${size}&page=${number}`;
      const call = startCall(options);
      const exchange = await transport({ method: 'GET', path: paged }, call);
      if (!exchange.answered) return unanswered(exchange);
      const next = announcesNextPage(exchange.headers) ? number + 1 : null;
      return report(
        call,
        decodeRest(
          exchange,
          schema.transform((read) => ({ ...read, next }))
        )
      );
    },

    async graphql(document, variables, schema, options, expects = () => false) {
      const call = startCall(options);
      const exchange = await transport(
        { method: 'POST', path: 'graphql', body: { query: document, variables } },
        call
      );
      return exchange.answered
        ? report(call, decodeGraphql(exchange, schema, expects))
        : unanswered(exchange);
    },
  };
}
