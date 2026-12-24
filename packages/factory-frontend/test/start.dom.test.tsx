import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  fakeV2Server,
  type FactoryV2IssueSearch,
  type FactoryV2Snapshot,
} from '@wallpaperdb/factory-http-contract';
import { FactoryApp } from '../src/canvas/app.js';
import { FactoryClient } from '../src/canvas/client.js';
import { componentTests } from './helpers/tags.js';

const json = (value: unknown) =>
  new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

async function sample() {
  const app = fakeV2Server({ epoch: 'start' });
  try {
    return (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
  } finally {
    await app.close();
  }
}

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
  'keeps found issues and a valid Start selection usable while a board refresh repeats the search',
  componentTests,
  async () => {
    let board = await sample();
    const issue = board.entities.issues['issue:1001'];
    const startAction = board.entities.actions['action:start-1001'];
    const commands: unknown[] = [];
    const client = new FactoryClient(async (path, init) => {
      if (init?.method === 'POST') {
        const command = JSON.parse(String(init.body));
        commands.push(command);
        return json({ commandId: command.commandId, state: 'succeeded', reasons: [] });
      }
      const url = new URL(String(path), 'http://controlled.invalid');
      if (url.pathname.endsWith('/issues/search'))
        return json({
          apiVersion: 2,
          query: url.searchParams.get('q') ?? '',
          coverage: board.meta.coverage,
          sources: board.entities.sources,
          users: board.entities.users,
          labels: board.entities.labels,
          repositories: board.entities.repositories,
          nextPageToken: null,
          hits: [{ issue, startAction }],
        } satisfies FactoryV2IssueSearch);
      return json(board);
    });
    const refreshBoard = async (version: string) => {
      act(() => window.dispatchEvent(new Event('pagehide')));
      board = {
        ...board,
        entities: {
          ...board.entities,
          issues: { ...board.entities.issues, [issue.id]: { ...issue, version } },
        },
      };
      // The repeated search stays in its debounce until the timers advance.
      await act(async () => window.dispatchEvent(new Event('pageshow')));
    };
    vi.useFakeTimers();
    await act(async () => {
      render(<FactoryApp client={client} />);
    });
    fireEvent.click(screen.getByRole('button', { name: '+ Start issue' }));
    await act(async () => vi.advanceTimersByTimeAsync(150));

    await refreshBoard('first-refresh');
    fireEvent.click(screen.getByRole('button', { name: '#1001 Add a searchable issue list' }));
    await refreshBoard('second-refresh');
    const start = screen.getByRole<HTMLButtonElement>('button', { name: 'Start selected issue' });
    expect(start.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(start);
    });

    expect(commands).toEqual([
      expect.objectContaining({ kind: 'start', actionId: startAction.id }),
    ]);
  }
);
