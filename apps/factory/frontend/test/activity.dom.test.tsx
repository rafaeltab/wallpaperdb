import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { FactoryActivity } from '../src/canvas/activity.js';
import type { ActivityFacts } from '../src/canvas/activity-model.js';
import { componentTests } from '../../test/helpers/tags.js';
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
const facts: ActivityFacts = {
  observedAt: '2026-11-17T12:00:00Z',
  coverage: [],
  uncertainty: [],
  coordinating: false,
  unresolved: [],
  admissionReasons: [{ code: 'paused', message: 'Admissions paused' }],
  items: [
    {
      id: 'github',
      category: 'refreshing-github',
      lifecycle: 'current',
      startedAt: '2026-11-17T12:00:00Z',
      issue: null,
      pullRequest: null,
      reason: 'Reading metadata',
    },
  ],
};
it(
  'names stopped work that needs attention instead of reporting an unknown status',
  componentTests,
  () => {
    const refresh = { failures: 0, lastSuccess: Date.parse(facts.observedAt) };
    render(
      <FactoryActivity
        facts={{ ...facts, items: [], unresolved: [930, 931] }}
        paused
        refresh={refresh}
      />
    );
    fireEvent.focus(screen.getByRole('button', { name: /Needs attention/ }));
    expect(
      screen.getByText('Stopped work awaiting reconciliation or manual recovery: #930, #931')
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Status unknown/ })).toBeNull();
    expect(screen.queryByText(/Activity coverage incomplete/)).toBeNull();
  }
);
it(
  'distinguishes unresolved outcomes from missing activity coverage in details',
  componentTests,
  () => {
    const uncertain = {
      ...facts,
      items: [],
      uncertainty: ['Managed execution or wait coverage is incomplete.'],
    };
    const refresh = { failures: 0, lastSuccess: Date.parse(facts.observedAt) };
    const { rerender } = render(<FactoryActivity facts={uncertain} paused refresh={refresh} />);
    fireEvent.focus(screen.getByRole('button', { name: /Status unknown/ }));
    expect(screen.getByText(uncertain.uncertainty[0])).toBeTruthy();
    expect(screen.queryByText(/Activity coverage incomplete/)).toBeNull();
    rerender(
      <FactoryActivity
        facts={{
          ...uncertain,
          coverage: [
            { category: 'implementing', state: 'unknown', reason: 'Missing lifecycle observation' },
          ],
        }}
        paused
        refresh={refresh}
      />
    );
    expect(screen.getByText(/Activity coverage incomplete/)).toBeTruthy();
    rerender(<FactoryActivity facts={{ ...facts, items: [] }} paused refresh={refresh} />);
    expect(screen.getByRole('button', { name: /Idle/ })).toBeTruthy();
  }
);

it(
  'shows prerequisite verification ahead of GitHub refresh with its own local timer and purpose',
  componentTests,
  async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-17T12:01:00Z'));
    const verification: ActivityFacts['items'][number] = {
      id: 'verification',
      category: 'checking-plan-freshness',
      lifecycle: 'current',
      startedAt: '2026-11-17T12:00:50Z',
      issue: null,
      pullRequest: null,
      reason: 'Verifying selected prerequisites using the collected planning snapshot',
    };
    const refresh = { failures: 0, lastSuccess: Date.parse(facts.observedAt) };
    const { rerender } = render(
      <FactoryActivity
        facts={{ ...facts, items: [...facts.items, verification] }}
        paused={false}
        refresh={refresh}
      />
    );
    const button = screen.getByRole('button', { name: /Checking plan freshness/ });
    fireEvent.focus(button);
    const tile = screen.getByTitle(verification.reason);
    expect(within(tile).getByRole('img', { name: 'Active' })).toBeTruthy();
    expect(within(tile).getByText('1 operation')).toBeTruthy();
    expect(within(tile).getByText('10s')).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(within(tile).getByText('12s')).toBeTruthy();
    rerender(<FactoryActivity facts={facts} paused={false} refresh={refresh} />);
    expect(screen.getByRole('button', { name: /Refreshing GitHub/ })).toBeTruthy();
    const inactive = screen.getByText('Checking plan freshness').parentElement;
    if (!inactive) throw new Error('Missing verification tile');
    expect(within(inactive).getByRole('img', { name: 'Inactive' })).toBeTruthy();
  }
);
it(
  'opens details on focus, pins on click and dismisses with Escape or outside click',
  componentTests,
  () => {
    render(
      <FactoryActivity
        facts={facts}
        paused
        refresh={{ failures: 0, lastSuccess: Date.parse(facts.observedAt) }}
      />
    );
    const button = screen.getByRole('button', { name: /Refreshing GitHub/ });
    fireEvent.mouseEnter(screen.getByRole('group', { name: 'Factory activity' }));
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(button.getAttribute('aria-expanded')).toBe('false');
    fireEvent.focus(button);
    expect(screen.getByRole('region', { name: 'Factory activity details' })).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Admissions paused' })).toBeTruthy();
    fireEvent.click(button);
    fireEvent.blur(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    fireEvent.pointerDown(document.body);
    expect(button.getAttribute('aria-expanded')).toBe('false');
    act(() => button.focus());
    fireEvent.keyDown(button, { key: 'Escape' });
    expect(button.getAttribute('aria-expanded')).toBe('false');
  }
);
it(
  'advances durations and relative age locally, preserves the absolute timestamp and recalculates live groups',
  componentTests,
  async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(facts.observedAt));
    const refresh = { failures: 0, lastSuccess: Date.parse(facts.observedAt) };
    const { rerender, unmount } = render(
      <FactoryActivity facts={facts} paused={false} refresh={refresh} />
    );
    fireEvent.mouseEnter(screen.getByRole('group', { name: 'Factory activity' }));
    const panel = screen.getByRole('region', { name: 'Factory activity details' });
    const updated = within(panel).getByText('Updated 2026-11-17 12:00:00 UTC');
    expect(updated.getAttribute('datetime')).toBe('2026-11-17T12:00:00.000Z');
    await act(() => vi.advanceTimersByTimeAsync(62000));
    expect(within(panel).getByText('1m 2s')).toBeTruthy();
    expect(within(panel).getByTitle('0 hours 1 minutes 2 seconds ago')).toBeTruthy();
    expect(within(panel).getByText('Updated 2026-11-17 12:00:00 UTC')).toBe(updated);
    rerender(<FactoryActivity facts={{ ...facts, items: [] }} paused={false} refresh={refresh} />);
    expect(screen.getByRole('button', { name: /Idle/ })).toBeTruthy();
    rerender(
      <FactoryActivity facts={facts} paused={false} refresh={{ ...refresh, failures: 3 }} />
    );
    expect(screen.getByRole('button', { name: /Disconnected/ })).toBeTruthy();
    expect(within(panel).getByText('Disconnected · last known data')).toBeTruthy();
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  }
);

it(
  'renders T3 refresh with its own local timer below GitHub priority and clears it on completion',
  componentTests,
  async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(facts.observedAt));
    const t3: ActivityFacts['items'][number] = {
      id: 't3',
      category: 'refreshing-t3',
      lifecycle: 'current',
      startedAt: '2026-11-17T11:59:50Z',
      issue: null,
      pullRequest: null,
      reason: 'Reading routine T3 thread metadata',
    };
    const refresh = { failures: 0, lastSuccess: Date.parse(facts.observedAt) };
    const { rerender } = render(
      <FactoryActivity
        facts={{ ...facts, items: [t3, ...facts.items] }}
        paused={false}
        refresh={refresh}
      />
    );
    expect(screen.getByRole('button', { name: /Refreshing GitHub/ })).toBeTruthy();
    fireEvent.focus(screen.getByRole('button', { name: /Refreshing GitHub/ }));
    const tile = screen.getByText('Refreshing T3 information').closest('div');
    if (!tile) throw new Error('Missing T3 detail tile');
    expect(within(tile).getByRole('img', { name: 'Active' })).toBeTruthy();
    expect(within(tile).getByText('1 operation')).toBeTruthy();
    expect(within(tile).getByText('10s')).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(within(tile).getByText('12s')).toBeTruthy();
    rerender(
      <FactoryActivity facts={{ ...facts, items: [t3] }} paused={false} refresh={refresh} />
    );
    expect(screen.getByRole('button', { name: /Refreshing T3 information.*12s/ })).toBeTruthy();
    rerender(<FactoryActivity facts={{ ...facts, items: [] }} paused={false} refresh={refresh} />);
    expect(screen.getByRole('button', { name: /Idle/ })).toBeTruthy();
    expect(within(tile).getByRole('img', { name: 'Inactive' })).toBeTruthy();
    expect(screen.queryByText(/Disconnected/)).toBeNull();
  }
);

it(
  'updates implementing counts and timers as newest work finishes or enters review',
  componentTests,
  () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-17T12:00:00Z'));
    const first: ActivityFacts['items'][number] = {
      id: 'one',
      category: 'implementing',
      lifecycle: 'current',
      issue: 1,
      pullRequest: null,
      startedAt: '2026-11-17T11:58:00Z',
      reason: 'Implementing',
    };
    const second = { ...first, id: 'two', issue: 2, startedAt: '2026-11-17T11:59:00Z' };
    const refresh = { failures: 0, lastSuccess: Date.parse(facts.observedAt) };
    const { rerender } = render(
      <FactoryActivity
        facts={{ ...facts, items: [first, second] }}
        paused={false}
        refresh={refresh}
      />
    );
    expect(screen.getByRole('button', { name: /Implementing 2 issues.*1m 0s/ })).toBeTruthy();
    fireEvent.focus(screen.getByRole('button'));
    rerender(
      <FactoryActivity facts={{ ...facts, items: [first] }} paused={false} refresh={refresh} />
    );
    expect(screen.getByRole('button', { name: /Implementing 1 issue.*2m 0s/ })).toBeTruthy();
    rerender(
      <FactoryActivity
        facts={{ ...facts, items: [first, { ...second, category: 'reviewing' }] }}
        paused={false}
        refresh={refresh}
      />
    );
    expect(screen.getByRole('button', { name: /Reviewing 1 issue/ })).toBeTruthy();
    const panel = screen.getByRole('region', { name: 'Factory activity details' });
    expect(within(panel).getByText('Implementing')).toBeTruthy();
    expect(within(panel).getAllByText('1 issue').length).toBe(2);
  }
);

it(
  'counts current publishing issues and advances the newest timer through joins, refreshes and departures',
  componentTests,
  async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(facts.observedAt));
    const refresh = { failures: 0, lastSuccess: Date.parse(facts.observedAt) };
    const older: ActivityFacts['items'][number] = {
      id: 'publish-1',
      category: 'publishing',
      lifecycle: 'current',
      issue: 1,
      pullRequest: null,
      startedAt: '2026-11-17T11:58:00Z',
      reason: 'Publishing reviewed changes',
    };
    const newer = { ...older, id: 'publish-2', issue: 2, startedAt: '2026-11-17T11:59:00Z' };
    const current = { ...facts, items: [...facts.items, older, newer] };
    const { rerender } = render(
      <FactoryActivity facts={current} paused={false} refresh={refresh} />
    );
    expect(screen.getByRole('button', { name: /Publishing 2 issues.*1m 0s/ })).toBeTruthy();
    fireEvent.focus(screen.getByRole('button', { name: /Publishing/ }));
    const panel = screen.getByRole('region', { name: 'Factory activity details' });
    expect(within(panel).getByText('Refreshing GitHub')).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(2000));
    rerender(<FactoryActivity facts={{ ...current }} paused={false} refresh={refresh} />);
    expect(screen.getByRole('button', { name: /Publishing 2 issues.*1m 2s/ })).toBeTruthy();
    rerender(
      <FactoryActivity
        facts={{ ...facts, items: [...facts.items, older] }}
        paused={false}
        refresh={refresh}
      />
    );
    expect(screen.getByRole('button', { name: /Publishing 1 issue.*2m 2s/ })).toBeTruthy();
    rerender(<FactoryActivity facts={facts} paused={false} refresh={refresh} />);
    expect(screen.getByRole('button', { name: /Refreshing GitHub/ })).toBeTruthy();
  }
);

it(
  'counts distinct reviewing issues, advances locally and recalculates after the newest review leaves',
  componentTests,
  async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(facts.observedAt));
    const refresh = { failures: 0, lastSuccess: Date.parse(facts.observedAt) };
    const older: ActivityFacts['items'][number] = {
      id: 'review-1',
      category: 'reviewing',
      lifecycle: 'current',
      issue: 1,
      pullRequest: null,
      startedAt: '2026-11-17T11:58:00Z',
      reason: 'Reviewing',
    };
    const newer = {
      ...older,
      id: 'review-2',
      issue: 2,
      startedAt: '2026-11-17T11:59:00Z',
      reason: 'Checking review evidence',
    };
    const implementation = {
      ...older,
      id: 'implementation',
      issue: 3,
      category: 'implementing' as const,
    };
    const items = [
      older,
      newer,
      { ...older, id: 'duplicate', reason: 'Confirming review completion' },
      implementation,
      ...facts.items,
    ];
    const { rerender } = render(
      <FactoryActivity facts={{ ...facts, items }} paused={false} refresh={refresh} />
    );
    expect(screen.getByRole('button', { name: /Reviewing 2 issues.*1m 0s/ })).toBeTruthy();
    fireEvent.focus(screen.getByRole('button'));
    const tile = screen.getByTitle(
      'Reviewing. Checking review evidence. Confirming review completion'
    );
    expect(within(tile).getByRole('img', { name: 'Active' })).toBeTruthy();
    expect(within(tile).getByText('2 issues')).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(screen.getByRole('button', { name: /Reviewing 2 issues.*1m 2s/ })).toBeTruthy();
    rerender(
      <FactoryActivity
        facts={{ ...facts, items: [older, implementation] }}
        paused={false}
        refresh={refresh}
      />
    );
    expect(screen.getByRole('button', { name: /Reviewing 1 issue.*2m 2s/ })).toBeTruthy();
    rerender(
      <FactoryActivity
        facts={{ ...facts, items: [older, implementation, { ...newer, category: 'publishing' }] }}
        paused={false}
        refresh={refresh}
      />
    );
    expect(screen.getByRole('button', { name: /Publishing 1 issue/ })).toBeTruthy();
    rerender(
      <FactoryActivity
        facts={{ ...facts, items: [implementation] }}
        paused={false}
        refresh={refresh}
      />
    );
    expect(screen.getByRole('button', { name: /Implementing 1 issue/ })).toBeTruthy();
    const inactive = screen.getByText('Reviewing').parentElement;
    if (!inactive) throw new Error('Missing review tile');
    expect(within(inactive).getByRole('img', { name: 'Inactive' })).toBeTruthy();
  }
);

it(
  'shows Planning with local model time and yields to managed implementation',
  componentTests,
  async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(facts.observedAt));
    const planning: ActivityFacts['items'][number] = {
      id: 'model:724',
      category: 'planning',
      lifecycle: 'current',
      issue: null,
      pullRequest: null,
      startedAt: '2026-11-17T11:59:30Z',
      reason: 'Advisory model assessing eligible work',
    };
    const refresh = { failures: 0, lastSuccess: Date.parse(facts.observedAt) };
    const { rerender } = render(
      <FactoryActivity
        facts={{ ...facts, items: [...facts.items, planning] }}
        paused={false}
        refresh={refresh}
      />
    );
    expect(screen.getByRole('button', { name: /Planning.*30s/ })).toBeTruthy();
    fireEvent.focus(screen.getByRole('button'));
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(screen.getByRole('button', { name: /Planning.*32s/ })).toBeTruthy();
    rerender(
      <FactoryActivity
        facts={{
          ...facts,
          items: [
            planning,
            { ...planning, id: 'implementation', category: 'implementing', issue: 724 },
          ],
        }}
        paused={false}
        refresh={refresh}
      />
    );
    expect(screen.getByRole('button', { name: /Implementing 1 issue/ })).toBeTruthy();
    expect(
      within(screen.getByRole('region', { name: 'Factory activity details' })).getByText('Planning')
    ).toBeTruthy();
    rerender(<FactoryActivity facts={facts} paused={false} refresh={refresh} />);
    expect(screen.getByRole('button', { name: /Refreshing GitHub/ })).toBeTruthy();
  }
);
