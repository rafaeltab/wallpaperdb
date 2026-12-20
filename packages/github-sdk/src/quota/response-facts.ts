import type { QuotaFacts, ResponseFacts, TokenScopes } from '../contract.js';

export const noResponseFacts: ResponseFacts = {
  quota: {
    resource: null,
    limit: null,
    remaining: null,
    used: null,
    resetAt: null,
    retryAfterSeconds: null,
    graphqlCost: null,
  },
  scopes: null,
};

function count(headers: Headers, name: string): number | null {
  const text = headers.get(name);
  if (text === null || !/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

function resetAt(headers: Headers): string | null {
  const seconds = count(headers, 'x-ratelimit-reset');
  if (seconds === null) return null;
  const instant = new Date(seconds * 1000);
  return Number.isNaN(instant.getTime()) ? null : instant.toISOString();
}

function scopes(headers: Headers): TokenScopes {
  const text = headers.get('x-oauth-scopes');
  if (text === null) return null;
  return text
    .split(',')
    .map((scope) => scope.trim())
    .filter((scope) => scope.length > 0);
}

export function responseFacts(headers: Headers, graphqlCost: number | null = null): ResponseFacts {
  const quota: QuotaFacts = {
    resource: headers.get('x-ratelimit-resource'),
    limit: count(headers, 'x-ratelimit-limit'),
    remaining: count(headers, 'x-ratelimit-remaining'),
    used: count(headers, 'x-ratelimit-used'),
    resetAt: resetAt(headers),
    retryAfterSeconds: count(headers, 'retry-after'),
    graphqlCost,
  };
  return { quota, scopes: scopes(headers) };
}
