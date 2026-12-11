import { z } from 'zod';
import type { CallOptions, GitHubFailure, GitHubResult, ResponseFacts } from './contract.js';
import { noResponseFacts, responseFacts } from './response-facts.js';
import type { Exchange, Transport, TransportRequest } from './transport.js';

/** Decodes untrusted response data into the value an operation returns. */
export type Decoder<Value> = z.ZodType<Value, z.ZodTypeDef, unknown>;

type Answer = Extract<Exchange, { answered: true }>;
type Body = { readonly value: unknown } | { readonly failure: GitHubFailure };

const errorBody = z.object({ message: z.string() });
const graphqlEnvelope = z.object({
  data: z.unknown().optional(),
  errors: z.array(z.object({ message: z.string() })).optional(),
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

function decode<Value>(
  schema: Decoder<Value>,
  value: unknown,
  facts: ResponseFacts
): GitHubResult<Value> {
  const decoded = schema.safeParse(value);
  if (!decoded.success) return failed(malformed(describeIssues(decoded.error)), facts);
  return { ok: true, value: decoded.data, ...facts };
}

function readBody(answer: Answer): Body {
  const value = parseJson(answer.text);
  if (answer.status >= 200 && answer.status < 300) {
    return value === undefined
      ? { failure: malformed('The response body is not JSON') }
      : { value };
  }
  const described = errorBody.safeParse(value);
  return {
    failure: {
      kind: 'unclassified',
      status: answer.status,
      message: described.success ? described.data.message : `GitHub answered HTTP ${answer.status}`,
    },
  };
}

function graphqlCost(data: unknown): number | null {
  const costed = costedData.safeParse(data);
  return costed.success ? costed.data.rateLimit.cost : null;
}

export interface Requests {
  rest<Value>(
    request: TransportRequest,
    schema: Decoder<Value>,
    options: CallOptions
  ): Promise<GitHubResult<Value>>;
  /** The document must select `rateLimit { cost }` for the result to report its query cost. */
  graphql<Value>(
    document: string,
    variables: Readonly<Record<string, unknown>>,
    schema: Decoder<Value>,
    options: CallOptions
  ): Promise<GitHubResult<Value>>;
}

export function createRequests(transport: Transport): Requests {
  return {
    async rest(request, schema, options) {
      const exchange = await transport(request, options);
      if (!exchange.answered) return unanswered(exchange);
      const facts = responseFacts(exchange.headers);
      const body = readBody(exchange);
      if ('failure' in body) return failed(body.failure, facts);
      return decode(schema, body.value, facts);
    },

    async graphql(document, variables, schema, options) {
      const exchange = await transport(
        { method: 'POST', path: 'graphql', body: { query: document, variables } },
        options
      );
      if (!exchange.answered) return unanswered(exchange);
      const body = readBody(exchange);
      if ('failure' in body) return failed(body.failure, responseFacts(exchange.headers));
      const envelope = graphqlEnvelope.safeParse(body.value);
      if (!envelope.success) {
        return failed(malformed(describeIssues(envelope.error)), responseFacts(exchange.headers));
      }
      const facts = responseFacts(exchange.headers, graphqlCost(envelope.data.data));
      const [error] = envelope.data.errors ?? [];
      if (error) {
        return failed(
          { kind: 'unclassified', status: exchange.status, message: error.message },
          facts
        );
      }
      return decode(schema, envelope.data.data, facts);
    },
  };
}
