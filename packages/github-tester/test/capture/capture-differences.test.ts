import { describe, expect, it } from 'vitest';
import type { Capture, CapturedExchange } from '../../src/capture/index.js';
import { captureDifferences, shapeDifferences } from '../helpers/capture-differences.js';
import { functionalDetailTests } from '../helpers/tags.js';

describe('capture differences', functionalDetailTests, () => {
  it('finds no difference between answers of the same shape', () => {
    const github = {
      name: 'captures',
      stars: 3,
      archivedAt: null,
      isPrivate: true,
      createdAt: '2026-12-11T07:42:11Z',
      owner: { login: 'hubot' },
      topics: ['a', 'b'],
      labels: [],
    };
    const simulated = {
      name: 'demo',
      stars: 0,
      archivedAt: null,
      isPrivate: false,
      createdAt: '2026-01-01T00:00:00Z',
      owner: { login: 'octocat' },
      topics: ['c'],
      labels: [],
    };

    expect(shapeDifferences(simulated, github)).toEqual([]);
  });

  it.each([
    ['a field GitHub answers', { name: 'demo' }, { name: 'x', id: 1 }, ['$.id: missing']],
    [
      'a field GitHub does not answer',
      { name: 'demo', extra: 1 },
      { name: 'x' },
      ['$.extra: not in the capture'],
    ],
    [
      'a value of another type',
      { id: '1' },
      { id: 1 },
      ['$.id: string instead of the captured number'],
    ],
    [
      'a value where GitHub answers none',
      { at: 'now' },
      { at: null },
      ['$.at: string instead of the captured null'],
    ],
    [
      'no value where GitHub answers one',
      { at: null },
      { at: 'now' },
      ['$.at: null instead of the captured string'],
    ],
    [
      'a time GitHub would not write',
      { at: '2026-01-01T00:00:00.000Z' },
      { at: '2026-01-01T00:00:00Z' },
      ['$.at: string instead of the captured timestamp'],
    ],
    [
      'a list where GitHub answers an object',
      { owner: [] },
      { owner: {} },
      ['$.owner: array instead of the captured object'],
    ],
    [
      'a nested difference',
      { owner: { id: 1 } },
      { owner: { id: 'U_1' } },
      ['$.owner.id: number instead of the captured string'],
    ],
  ] as const)('reports %s', (_case, simulated, github, differences) => {
    expect(shapeDifferences(simulated, github)).toEqual(differences);
  });

  it('compares each list element with the elements GitHub answered', () => {
    const github = {
      nodes: [
        { id: 'I_1', closedAt: null },
        { id: 'I_2', closedAt: '2026-12-11T07:42:11Z' },
      ],
    };

    expect(
      shapeDifferences({ nodes: [{ id: 'I_9', closedAt: '2026-01-01T00:00:00Z' }] }, github)
    ).toEqual([]);
    expect(shapeDifferences({ nodes: [{ id: 9, closedAt: null }] }, github)).toEqual([
      '$.nodes.0.id: number instead of the captured string',
    ]);
  });

  it('compares a typed element only with GitHub elements of that type', () => {
    const github = {
      nodes: [
        { __typename: 'CheckRun', name: 'build' },
        { __typename: 'StatusContext', context: 'ci' },
      ],
    };

    expect(
      shapeDifferences({ nodes: [{ __typename: 'StatusContext', context: 'lint' }] }, github)
    ).toEqual([]);
    expect(
      shapeDifferences({ nodes: [{ __typename: 'StatusContext', name: 'lint' }] }, github)
    ).toEqual(['$.nodes.0.context: missing', '$.nodes.0.name: not in the capture']);
    expect(shapeDifferences({ nodes: [{ __typename: 'Commit', oid: 'abc' }] }, github)).toEqual([
      '$.nodes.0: the capture has no element of this type',
    ]);
  });

  it('reports a list that is empty on one side only', () => {
    expect(shapeDifferences({ nodes: [] }, { nodes: [1] })).toEqual([
      '$.nodes: empty instead of the captured elements',
    ]);
    expect(shapeDifferences({ nodes: [1] }, { nodes: [] })).toEqual([
      '$.nodes: elements instead of the captured empty list',
    ]);
  });

  function exchange(changes: {
    readonly request?: Partial<CapturedExchange['request']>;
    readonly response?: Partial<CapturedExchange['response']>;
  }): CapturedExchange {
    return {
      request: {
        method: 'GET',
        path: '/repos/octocat/demo/issues/12',
        headers: { accept: 'application/vnd.github+json' },
        body: null,
        ...changes.request,
      },
      response: {
        status: 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'x-ratelimit-remaining': '4999',
        },
        body: { number: 12 },
        ...changes.response,
      },
    };
  }

  const capture = (...exchanges: CapturedExchange[]): Capture => ({
    operation: 'readRateLimit',
    exchanges,
  });

  it('finds no difference between captures that differ only in their values', () => {
    const github = capture(
      exchange({
        request: { path: '/repos/octocat/demo/issues/7' },
        response: {
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'x-ratelimit-remaining': '12',
            'x-github-media-type': 'github.v3; format=json',
          },
          body: { number: 7 },
        },
      })
    );

    expect(captureDifferences(capture(exchange({})), github)).toEqual([]);
  });

  const announcing = (link: string) =>
    capture(exchange({ response: { headers: { 'content-type': 'application/json', link } } }));
  const announced =
    '<https://api.github.com/repositories/1492350441/issues/4/dependencies/blocked_by?per_page=1&page=2>; rel="next"';

  it('finds no difference when the next page is announced at the address of another GitHub', () => {
    const simulated = announcing(
      '<http://127.0.0.1:40123/repositories/1/issues/9/dependencies/blocked_by?per_page=5&page=3>; rel="next"'
    );

    expect(captureDifferences(simulated, announcing(announced))).toEqual([]);
  });

  it('reports a page announced in another way than GitHub announces it', () => {
    const link =
      '<http://127.0.0.1:40123/repos/octocat/demo/issues/9/dependencies/blocked_by?page=3>; rel="next"';

    expect(captureDifferences(announcing(link), announcing(announced))).toEqual([
      `response 1: header link is "${link}" instead of the captured "${announced}"`,
    ]);
  });

  it.each([
    [
      'another method',
      { request: { method: 'POST' } },
      ['request 1: POST instead of the captured GET'],
    ],
    [
      'another path',
      { request: { path: '/repos/octocat/demo/pulls/12' } },
      [
        'request 1: path /repos/octocat/demo/pulls/12 instead of the captured /repos/octocat/demo/issues/12',
      ],
    ],
    [
      'another header',
      { request: { headers: { accept: 'application/json' } } },
      [
        'request 1: header accept is "application/json" instead of the captured "application/vnd.github+json"',
      ],
    ],
    [
      'an added header',
      { request: { headers: { accept: 'application/vnd.github+json', 'x-new': '1' } } },
      ['request 1: header x-new is "1" instead of the captured nothing'],
    ],
    [
      'a dropped header',
      { request: { headers: {} } },
      ['request 1: header accept is nothing instead of the captured "application/vnd.github+json"'],
    ],
    [
      'a request body of another shape',
      { request: { body: { title: 'Changed' } } },
      ['request 1 body $: object instead of the captured null'],
    ],
    [
      'another status',
      { response: { status: 201 } },
      ['response 1: status 201 instead of the captured 200'],
    ],
    [
      'a header GitHub does not send',
      { response: { headers: { 'x-tester': 'yes' } } },
      ['response 1: header x-tester is not in the capture'],
    ],
    [
      'a header in another format',
      { response: { headers: { 'content-type': 'application/json' } } },
      [
        'response 1: header content-type is "application/json" instead of the captured "application/json; charset=utf-8"',
      ],
    ],
    [
      'an answer of another shape',
      { response: { body: { number: '12' } } },
      ['response 1 body $.number: string instead of the captured number'],
    ],
  ] as const)('reports %s', (_case, changes, differences) => {
    expect(captureDifferences(capture(exchange(changes)), capture(exchange({})))).toEqual(
      differences
    );
  });

  it('reports a GraphQL document that changed since the capture', () => {
    const sent = (query: string) =>
      capture(
        exchange({
          request: { method: 'POST', path: '/graphql', body: { query, variables: { n: 1 } } },
        })
      );

    expect(captureDifferences(sent('query A { a }'), sent('query A { a }'))).toEqual([]);
    expect(captureDifferences(sent('query A { a b }'), sent('query A { a }'))).toEqual([
      'request 1: the GraphQL document is not the captured one',
    ]);
  });

  it('reports a different number of exchanges', () => {
    expect(captureDifferences(capture(exchange({})), capture(exchange({}), exchange({})))).toEqual([
      '1 exchanges instead of the captured 2',
    ]);
  });
});
