import { describe, expect, it } from 'vitest';
import { type RecordedExchange, scrubExchange, secretsIn } from '../../src/capture/index.js';
import { functionalDetailTests } from '../helpers/tags.js';

const token = 'not-a-real-token-0123456789';

function exchange(changes: {
  readonly request?: Partial<RecordedExchange['request']>;
  readonly response?: Partial<RecordedExchange['response']>;
}): RecordedExchange {
  return {
    request: { method: 'GET', path: '/rate_limit', headers: {}, body: '', ...changes.request },
    response: { status: 200, headers: {}, body: '{}', ...changes.response },
  };
}

describe('capture scrubbing', functionalDetailTests, () => {
  it('replaces the token in the authorization header', () => {
    const scrubbed = scrubExchange(
      exchange({ request: { headers: { authorization: `Bearer ${token}` } } }),
      token
    );

    expect(scrubbed.request.headers).toEqual({ authorization: 'Bearer <redacted>' });
  });

  it('replaces the token wherever GitHub or the SDK repeats it', () => {
    const scrubbed = scrubExchange(
      exchange({
        request: { path: `/rate_limit?access_token=${token}`, body: `{"query":"${token}"}` },
        response: {
          headers: { link: `<https://x.test/?t=${token}>` },
          body: `{"echo":"${token}"}`,
        },
      }),
      token
    );

    expect(JSON.stringify(scrubbed)).not.toContain(token);
    expect(scrubbed.request.path).toBe('/rate_limit?access_token=<redacted>');
    expect(scrubbed.response.body).toEqual({ echo: '<redacted>' });
  });

  it('keeps the request headers the SDK chose and drops the transport ones', () => {
    const scrubbed = scrubExchange(
      exchange({
        request: {
          headers: {
            accept: 'application/vnd.github+json',
            'x-github-api-version': '2022-11-28',
            'user-agent': 'github-sdk',
            'content-type': 'application/json',
            host: '127.0.0.1:4000',
            connection: 'keep-alive',
            'content-length': '12',
            'accept-encoding': 'gzip, deflate',
            'accept-language': '*',
            'sec-fetch-mode': 'cors',
            cookie: 'session=abc',
          },
        },
      }),
      token
    );

    expect(scrubbed.request.headers).toEqual({
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
      'user-agent': 'github-sdk',
      'x-github-api-version': '2022-11-28',
    });
  });

  it('keeps only the response headers that describe the API', () => {
    const scrubbed = scrubExchange(
      exchange({
        response: {
          headers: {
            'content-type': 'application/json; charset=utf-8',
            link: '<https://api.github.com/x?page=2>; rel="next"',
            'retry-after': '60',
            'x-accepted-oauth-scopes': 'repo',
            'x-github-api-version-selected': '2022-11-28',
            'x-github-media-type': 'github.v3; format=json',
            'x-oauth-scopes': 'repo, project',
            'x-ratelimit-limit': '5000',
            'x-ratelimit-resource': 'core',
            'x-github-request-id': 'ABCD:1234:5678',
            'x-oauth-client-id': '0123456789abcdef',
            'set-cookie': 'session=abc',
            date: 'Fri, 11 Dec 2026 07:42:23 GMT',
            server: 'github.com',
          },
        },
      }),
      token
    );

    expect(scrubbed.response.headers).toEqual({
      'content-type': 'application/json; charset=utf-8',
      link: '<https://api.github.com/x?page=2>; rel="next"',
      'retry-after': '60',
      'x-accepted-oauth-scopes': 'repo',
      'x-github-api-version-selected': '2022-11-28',
      'x-github-media-type': 'github.v3; format=json',
      'x-oauth-scopes': 'repo, project',
      'x-ratelimit-limit': '5000',
      'x-ratelimit-resource': 'core',
    });
  });

  it('replaces email and IP addresses and keeps the SSH remote', () => {
    const scrubbed = scrubExchange(
      exchange({
        response: {
          body: JSON.stringify({
            viewerPossibleCommitEmails: [
              'someone@example.org',
              '1+someone@users.noreply.github.com',
            ],
            sshUrl: 'git@github.com:octocat/demo.git',
            message: 'API rate limit exceeded for 203.0.113.7.',
            nested: [{ email: 'other@example.org' }],
            count: 3,
            missing: null,
          }),
        },
      }),
      token
    );

    expect(scrubbed.response.body).toEqual({
      viewerPossibleCommitEmails: ['redacted@example.com', 'redacted@example.com'],
      sshUrl: 'git@github.com:octocat/demo.git',
      message: 'API rate limit exceeded for 192.0.2.1.',
      nested: [{ email: 'redacted@example.com' }],
      count: 3,
      missing: null,
    });
  });

  it('stores a JSON body as data, other text as text and no body as null', () => {
    const scrubbed = scrubExchange(
      exchange({
        request: { body: '{"query":"query { viewer { login } }"}' },
        response: { body: '<html>Bad gateway</html>' },
      }),
      token
    );

    expect(scrubbed.request.body).toEqual({ query: 'query { viewer { login } }' });
    expect(scrubbed.response.body).toBe('<html>Bad gateway</html>');
    expect(scrubExchange(exchange({}), token).request.body).toBeNull();
  });

  it('finds nothing secret in a scrubbed exchange', () => {
    const scrubbed = scrubExchange(
      exchange({
        request: { headers: { authorization: `Bearer ${token}` } },
        response: {
          headers: { 'set-cookie': 'session=abc' },
          body: JSON.stringify({ email: 'someone@example.org', sshUrl: 'git@github.com:o/r.git' }),
        },
      }),
      token
    );

    expect(secretsIn(scrubbed)).toEqual([]);
  });

  // Built at run time so that this file holds nothing a secret scanner would report.
  const encoded = (part: object) => Buffer.from(JSON.stringify(part)).toString('base64url');
  const webToken = [encoded({ alg: 'HS256' }), encoded({ sub: '1234567890' }), 'c2lnbmF0dXJl'].join(
    '.'
  );

  it.each([
    ['a GitHub token', { value: `gho_${'a1B2'.repeat(9)}` }],
    ['a GitHub token', { value: `see github_pat_${'a1B2_'.repeat(8)}` }],
    ['a bearer credential', { note: `Bearer ${'abcd'.repeat(5)}` }],
    ['a JSON Web Token', { value: webToken }],
    ['a private key', { value: ['-----BEGIN', 'RSA', 'PRIVATE', 'KEY-----'].join(' ') }],
    ['an email address', { value: 'someone@example.org' }],
    ['an IP address', { value: 'from 203.0.113.7' }],
  ] as const)('reports %s by where it is, without repeating it', (kind, body) => {
    const [key, secret] = Object.entries(body)[0];

    const found = secretsIn({ response: { body: { nested: [body] } } });

    expect(found).toEqual([`response.body.nested.0.${key}: ${kind}`]);
    expect(found.join()).not.toContain(secret);
  });

  it.each([
    ['authorization', 'Bearer abc', 'an unredacted credential'],
    ['Authorization', 'abc', 'an unredacted credential'],
    ['proxy-authorization', 'Basic abc', 'an unredacted credential'],
    ['cookie', 'a=b', 'a cookie'],
    ['set-cookie', 'a=b', 'a cookie'],
  ] as const)('reports a %s header that still has its value', (name, value, kind) => {
    expect(secretsIn({ request: { headers: { [name]: value } } })).toEqual([
      `request.headers.${name}: ${kind}`,
    ]);
  });
});
