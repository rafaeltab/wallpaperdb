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
