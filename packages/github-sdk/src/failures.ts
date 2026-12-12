import { z } from 'zod';
import type {
  GitHubFailure,
  GitHubRefusal,
  GraphqlErrorDetail,
  ValidationErrorDetail,
} from './contract.js';

const refusalBody = z.object({ message: z.string() });

const validationError = z.union([
  z.string().transform(
    (message): ValidationErrorDetail => ({
      resource: null,
      field: null,
      code: null,
      message,
      value: null,
    })
  ),
  z
    .object({
      resource: z.string().nullish(),
      field: z.string().nullish(),
      code: z.string().nullish(),
      message: z.string().nullish(),
      value: z.unknown(),
    })
    .transform(
      ({ resource, field, code, message, value }): ValidationErrorDetail => ({
        resource: resource ?? null,
        field: field ?? null,
        code: code ?? null,
        message: message ?? null,
        value: value ?? null,
      })
    ),
]);
const rejectionBody = z.object({ errors: z.array(validationError) });

/**
 * GitHub marks a secondary rate limit only in the wording of its message, so this is the one place
 * that reads error text.
 */
const secondaryRateLimit = /secondary rate limit|abuse detection/i;

export const graphqlError = z
  .object({
    type: z.string().nullish(),
    message: z.string(),
    path: z.array(z.union([z.string(), z.number()])).nullish(),
    locations: z.array(z.object({ line: z.number(), column: z.number() })).nullish(),
    extensions: z.record(z.unknown()).nullish(),
  })
  .transform(
    ({ type, message, path, locations, extensions }): GraphqlErrorDetail => ({
      type: type ?? null,
      message,
      path: path ?? null,
      locations: locations ?? null,
      extensions: extensions ?? null,
    })
  );

function rateLimitKind(headers: Headers, message: string): GitHubRefusal['kind'] | null {
  if (headers.has('retry-after') || secondaryRateLimit.test(message)) return 'secondary-rate-limit';
  return headers.get('x-ratelimit-remaining') === '0' ? 'primary-quota-exhausted' : null;
}

function refusalKind(status: number, headers: Headers, message: string): GitHubRefusal['kind'] {
  if (status === 401) return 'authentication';
  if (status === 403) return rateLimitKind(headers, message) ?? 'permission';
  if (status === 429) return rateLimitKind(headers, message) ?? 'secondary-rate-limit';
  if (status === 404) return 'not-found';
  return status >= 500 ? 'server-error' : 'validation-rejected';
}

/** Classifies an answer whose status is not a success. */
export function refusalOf(status: number, headers: Headers, body: unknown): GitHubFailure {
  const described = refusalBody.safeParse(body);
  const message = described.success ? described.data.message : `GitHub answered HTTP ${status}`;
  if (status < 400) return { kind: 'malformed-response', message };
  const kind = refusalKind(status, headers, message);
  if (kind !== 'validation-rejected') return { kind, status, message };
  const listed = rejectionBody.safeParse(body);
  return { kind, status, message, errors: listed.success ? listed.data.errors : [] };
}

/** Classifies a successful GraphQL answer that lists at least one error. */
export function graphqlFailureOf(
  status: number,
  headers: Headers,
  errors: readonly GraphqlErrorDetail[]
): GitHubFailure {
  const secondary = errors.find((error) => secondaryRateLimit.test(error.message));
  if (secondary) return { kind: 'secondary-rate-limit', status, message: secondary.message };
  const limited = errors.find((error) => error.type === 'RATE_LIMITED');
  if (!limited) return { kind: 'graphql-errors', errors };
  const kind = headers.has('retry-after') ? 'secondary-rate-limit' : 'primary-quota-exhausted';
  return { kind, status, message: limited.message };
}
