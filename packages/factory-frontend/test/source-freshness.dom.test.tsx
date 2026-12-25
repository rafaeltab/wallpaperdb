import { type FactoryV2Snapshot, fakeV2Server } from '@wallpaperdb/factory-http-contract';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FactoryApp } from '../src/canvas/app.js';
import { FactoryClient } from '../src/canvas/client.js';
import { componentTests } from './helpers/tags.js';

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute('open');
  };
  HTMLDialogElement.prototype.show = function () {
    this.setAttribute('open', '');
  };
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it(
  'dates the factory by its latest confirmation while the board is unchanged',
  componentTests,
  async () => {
    const app = fakeV2Server();
    const seed = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
    await app.close();
    vi.useFakeTimers();
    let observedAt = '2026-12-25T03:00:00.000Z';
    let reads = 0;
    const client = new FactoryClient(async () => {
      const headers = { etag: '"1"', 'x-factory-observed-at': observedAt };
      return ++reads === 1
        ? new Response(JSON.stringify(seed), { headers })
        : new Response(null, { status: 304, headers });
    });
    await act(async () => {
      render(<FactoryApp client={client} />);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Factory settings' }));
    const label = () => screen.getByText(/^factory: /).textContent;
    expect(label()).toContain('2026-12-25T03:00:00.000Z');

    observedAt = '2026-12-25T03:00:02.000Z';
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(label()).toContain('2026-12-25T03:00:02.000Z');

    // A stalled factory keeps answering polls, but its date stands still.
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(reads).toBeGreaterThan(20);
    expect(label()).toContain('2026-12-25T03:00:02.000Z');
  }
);

it(
  'fetches the board again when an earlier response was never displayed',
  componentTests,
  async () => {
    const app = fakeV2Server();
    const board = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
    await app.close();
    const etag = '"1"';
    const client = new FactoryClient(async (_path, init) =>
      new Headers(init?.headers).get('if-none-match') === etag
        ? new Response(null, { status: 304, headers: { etag } })
        : new Response(JSON.stringify(board), { headers: { etag } })
    );
    await client.board();

    // An idle factory makes no other revision that could replace the missing board.
    await act(async () => {
      render(<FactoryApp client={client} />);
    });
    expect(screen.getByRole('button', { name: 'Factory settings' })).toBeTruthy();
  }
);

it(
  'ignores the date of a response that arrives after its poll was aborted',
  componentTests,
  async () => {
    const poll = new AbortController();
    const client = new FactoryClient(async () => {
      poll.abort();
      return new Response(null, {
        status: 304,
        headers: { 'x-factory-observed-at': '2026-12-25T03:00:00.000Z' },
      });
    });
    await expect(client.board(poll.signal)).rejects.toThrow('Aborted');
    expect(client.observedAt).toBeNull();
  }
);

it('shows the factory as unobserved until its first job confirmation', componentTests, async () => {
  const app = fakeV2Server();
  const board = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
  await app.close();
  const { 'source:factory': factory, 'source:github': github } = board.entities.sources;
  if (!factory?.observedAt || !github?.observedAt) throw new Error('Expected dated sources');
  const client = new FactoryClient(async () => new Response(JSON.stringify(board)));
  await act(async () => {
    render(<FactoryApp client={client} />);
  });
  fireEvent.click(screen.getByRole('button', { name: 'Factory settings' }));

  const label = screen.getByText(/^factory: /).textContent;
  expect(label).toContain('unobserved');
  expect(label).not.toContain(factory.observedAt);
  expect(screen.getByText(/^github: /).textContent).toContain(github.observedAt);
});
