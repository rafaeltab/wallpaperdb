import type { CapturedExchange, RecordedExchange } from './contract.js';

export const redacted = '<redacted>';

/** Request headers the HTTP client adds on its own, which say nothing about the SDK's request. */
const transportHeaders = new Set([
  'accept-encoding',
  'accept-language',
  'connection',
  'content-length',
  'host',
  'keep-alive',
  'sec-fetch-mode',
  'transfer-encoding',
]);
const credentialHeaders = new Set(['authorization', 'proxy-authorization']);
const cookieHeaders = new Set(['cookie', 'set-cookie']);

/** Response headers that describe GitHub's API. Every other response header is left out. */
const apiResponseHeaders = new Set([
  'content-type',
  'link',
  'retry-after',
  'x-accepted-oauth-scopes',
  'x-github-api-version-selected',
  'x-github-media-type',
  'x-oauth-scopes',
]);

interface IdentifyingValue {
  readonly label: string;
  readonly pattern: RegExp;
  readonly placeholder: string;
  /** Matches that identify nobody, such as the user of every GitHub SSH remote. */
  readonly harmless: readonly string[];
}

const identifyingValues: readonly IdentifyingValue[] = [
  {
    label: 'an email address',
    pattern: /[\w.%+-]+@[\w-]+(?:\.[\w-]+)+/g,
    placeholder: 'redacted@example.com',
    harmless: ['git@github.com'],
  },
  {
    label: 'an IP address',
    pattern: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g,
    placeholder: '192.0.2.1',
    harmless: [],
  },
];

const credentialShapes: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: 'a GitHub token', pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_\w{20,}/ },
  { label: 'a bearer credential', pattern: /\b(?:Bearer|Basic)\s+[\w.~+/=-]{16,}/i },
  { label: 'a JSON Web Token', pattern: /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]+/ },
  { label: 'a private key', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
];

function scrubText(text: string, token: string): string {
  const withoutToken = token.length > 0 ? text.replaceAll(token, redacted) : text;
  return identifyingValues.reduce(
    (scrubbed, { pattern, placeholder, harmless }) =>
      scrubbed.replace(pattern, (match) => (harmless.includes(match) ? match : placeholder)),
    withoutToken
  );
}

function scrubValue(value: unknown, token: string): unknown {
  if (typeof value === 'string') return scrubText(value, token);
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, token));
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, scrubValue(item, token)])
  );
}

function redactCredential(value: string): string {
  const [scheme, ...credentials] = value.split(' ');
  return credentials.length > 0 ? `${scheme} ${redacted}` : redacted;
}

function scrubHeaders(
  headers: Readonly<Record<string, string>>,
  kept: (name: string) => boolean,
  token: string
): Record<string, string> {
  const entries = Object.entries(headers)
    .map(([name, value]) => [name.toLowerCase(), value] as const)
    .filter(([name]) => kept(name) && !cookieHeaders.has(name))
    .map(([name, value]) => [
      name,
      credentialHeaders.has(name) ? redactCredential(value) : scrubText(value, token),
    ])
    .sort(([left], [right]) => left.localeCompare(right));
  return Object.fromEntries(entries);
}

function decodeBody(text: string): unknown {
  if (text.length === 0) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const sentBySdk = (name: string) => !transportHeaders.has(name);
const describesApi = (name: string) =>
  apiResponseHeaders.has(name) || name.startsWith('x-ratelimit-');

/** Turns an exchange into what is stored: no credentials, no cookies, no email or IP addresses. */
export function scrubExchange({ request, response }: RecordedExchange, token: string) {
  const scrubbed: CapturedExchange = {
    request: {
      method: request.method,
      path: scrubText(request.path, token),
      headers: scrubHeaders(request.headers, sentBySdk, token),
      body: scrubValue(decodeBody(request.body), token),
    },
    response: {
      status: response.status,
      headers: scrubHeaders(response.headers, describesApi, token),
      body: scrubValue(decodeBody(response.body), token),
    },
  };
  return scrubbed;
}

function secretsInText(text: string): string[] {
  const credentials = credentialShapes
    .filter(({ pattern }) => pattern.test(text))
    .map(({ label }) => label);
  const identifying = identifyingValues
    .filter(({ pattern, placeholder, harmless }) =>
      (text.match(pattern) ?? []).some(
        (match) => match !== placeholder && !harmless.includes(match)
      )
    )
    .map(({ label }) => label);
  return [...credentials, ...identifying];
}

function secretsInHeader(name: string, value: unknown): string[] {
  if (cookieHeaders.has(name)) return ['a cookie'];
  if (!credentialHeaders.has(name)) return [];
  return typeof value === 'string' && value.endsWith(redacted) ? [] : ['an unredacted credential'];
}

function secretsAt(path: readonly string[], value: unknown): string[] {
  const name = (path.at(-1) ?? '').toLowerCase();
  const inHeader = secretsInHeader(name, value);
  if (inHeader.length > 0) return inHeader.map((secret) => `${path.join('.')}: ${secret}`);
  if (typeof value === 'string') {
    return secretsInText(value).map((secret) => `${path.join('.')}: ${secret}`);
  }
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, item]) => secretsAt([...path, key], item));
}

/**
 * Lists every credential-shaped or identifying value left in a capture, as where it is and what it
 * looks like. The value itself is never repeated, because the list ends up in test output.
 */
export function secretsIn(capture: unknown): string[] {
  return secretsAt([], capture);
}
