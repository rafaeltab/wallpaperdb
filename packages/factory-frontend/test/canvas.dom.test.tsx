import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  within,
  waitFor,
} from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  fakeV2Server,
  type FactoryV2Command,
  type FactoryV2CommandReceipt,
  type FactoryV2IssueSearch,
  type FactoryV2Snapshot,
} from '@wallpaperdb/factory-http-contract';
import { requireFixture } from './helpers/required.js';
import { FactoryApp } from '../src/canvas/app.js';
import { Icon } from '../src/canvas/canvas-presentation.js';
import { FactoryClient } from '../src/canvas/client.js';
import { useFactory } from '../src/canvas/use-factory.js';
import { componentTests } from './helpers/tags.js';
const json = (value: unknown) =>
  new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
async function sample() {
  const app = fakeV2Server({ epoch: 'dom' });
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
it.each([
  { state: 'open', draft: false, open: 2, drafts: 0 },
  { state: 'open', draft: true, open: 1, drafts: 1 },
  { state: 'closed', draft: false, open: 1, drafts: 0 },
  { state: 'merged', draft: false, open: 1, drafts: 0 },
  { state: 'unknown', draft: false, open: 1, drafts: 0 },
] as const)(
  'counts open PRs for $state / draft $draft without hiding retained recovery',
  componentTests,
  async ({ state, draft, open, drafts }) => {
    const board = await sample(),
      target = board.entities.pullRequests['pr:2003'],
      peer = board.entities.pullRequests['pr:2004'],
      item = board.entities.items['item:1003'],
      stack = Object.values(board.entities.stacks).find((s) =>
        s.pullRequestIdsBaseToTip.includes(target.id)
      );
    if (
      target.metadata.state !== 'known' ||
      peer.metadata.state !== 'known' ||
      !stack?.pullRequestIdsBaseToTip.includes(peer.id) ||
      item.subject.kind !== 'pull-request' ||
      item.subject.pullRequestId !== target.id
    )
      throw new Error('Expected the sample stack and its retained PR work item');
    const value: FactoryV2Snapshot = {
      ...board,
      entities: {
        ...board.entities,
        pullRequests: {
          ...board.entities.pullRequests,
          [target.id]: {
            ...target,
            metadata:
              state === 'unknown'
                ? { state: 'unknown', sourceId: target.metadata.sourceId, reason: 'Unavailable' }
                : { ...target.metadata, value: { ...target.metadata.value, state, draft } },
          },
          [peer.id]: {
            ...peer,
            metadata: {
              ...peer.metadata,
              value: { ...peer.metadata.value, state: 'open', draft: false },
            },
          },
        },
        items: {
          ...board.entities.items,
          [item.id]: {
            ...item,
            status: {
              code: 'manual-recovery',
              label: 'Manual recovery of retained comparison',
              active: false,
              since: null,
            },
            attention: { state: 'required', sourceIds: [] },
          },
        },
      },
    };
    const client = new FactoryClient(async () => json(value));
    const { container } = render(<FactoryApp client={client} />);
    const collapse = await screen.findByRole('button', { name: `Collapse stack ${stack.id}` });
    const panel = collapse.closest('section');
    if (!panel) throw new Error('Expected the rendered PR panel');
    expect(within(panel).getByRole('img', { name: `Open PRs: ${open}` })).toBeTruthy();
    expect(within(panel).getByRole('img', { name: `Draft PRs: ${drafts}` })).toBeTruthy();
    expect(container.querySelectorAll('.cc-item')).toHaveLength(
      Object.keys(value.entities.items).length
    );
    expect(screen.getByText('Manual recovery of retained comparison')).toBeTruthy();
    expect(within(panel).queryByText('? unknown') !== null).toBe(state === 'unknown');
    if (state === 'closed') {
      const user = userEvent.setup();
      await user.click(collapse);
      expect(within(panel).getByRole('img', { name: `Open PRs: ${open}` })).toBeTruthy();
      await user.click(screen.getByRole('button', { name: `Expand stack ${stack.id}` }));
      expect(screen.getByText('Manual recovery of retained comparison')).toBeTruthy();
    }
  }
);
it(
  'retains last-known items when refresh fails and disables command controls',
  componentTests,
  async () => {
    const sampled = await sample();
    const board = {
      ...sampled,
      meta: {
        ...sampled.meta,
        transport: { ...sampled.meta.transport, suggestedPollMs: 30000 },
      },
    };
    let offline = false,
      posts = 0;
    const client = new FactoryClient(async (_path, init) => {
      if (init?.method === 'POST') posts++;
      if (offline) throw new TypeError('offline');
      return json(board);
    });
    const user = userEvent.setup();
    render(<FactoryApp client={client} />);
    await screen.findByText('Implement the command centre');
    offline = true;
    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
      window.dispatchEvent(new Event('pageshow'));
    });
    await user.hover(screen.getByRole('button', { name: /Status unknown/ }));
    await screen.findByText('Refresh failed 1/3');
    expect(screen.queryByText(/Showing last-known board/)).toBeNull();
    expect(screen.getByText('Implement the command centre')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Factory settings' }));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Apply controls' }).disabled).toBe(
      true
    );
    expect(posts).toBe(0);
  }
);
it(
  'preserves a dirty control draft and blocks saving when the observed control version changes',
  componentTests,
  async () => {
    let board = await sample();
    const client = new FactoryClient(async () => json(board));
    const user = userEvent.setup();
    render(<FactoryApp client={client} />);
    await screen.findByText('Implement the command centre');
    await user.click(screen.getByRole('button', { name: 'Factory settings' }));
    const input = screen.getByLabelText<HTMLInputElement>('Concurrency', { exact: true });
    await user.clear(input);
    await user.type(input, '7');
    board = {
      ...board,
      meta: {
        ...board.meta,
        factory: {
          ...board.meta.factory,
          version: 'new-controls',
          concurrency: { limit: { kind: 'limited', maximum: 9 }, occupied: 2 },
        },
      },
    };
    await act(async () => {
      // Keep the already-active pageshow, then restore the page to refresh immediately.
      window.dispatchEvent(new Event('pageshow'));
      window.dispatchEvent(new Event('pagehide'));
      window.dispatchEvent(new Event('pageshow'));
    });
    await screen.findByText(/Factory controls changed while editing/);
    expect(input.value).toBe('7');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Apply controls' }).disabled).toBe(
      true
    );
  }
);
it(
  'allows limit changes while admissions remain paused after planning exhaustion',
  componentTests,
  async () => {
    const seed = await sample();
    const board: FactoryV2Snapshot = {
      ...seed,
      meta: {
        ...seed.meta,
        factory: {
          ...seed.meta.factory,
          paused: true,
          planning: {
            maximumAttempts: 3,
            consecutiveModelDeadlineFailures: 3,
            pendingNoticeCount: 1,
            notice: {
              id: 'planning-notice:exhausted',
              version: 'unseen',
              createdAt: '2026-11-08T12:15:00.000Z',
              acknowledgedAt: null,
              failures: [0, 15, 30].map((startMinute) => {
                const time = (offset: number) =>
                  `2026-11-08T12:${String(startMinute + offset).padStart(2, '0')}:00.000Z`;
                return {
                  attemptId: `automatic-attempt-${startMinute}`,
                  code: 'model-deadline',
                  message: 'Automatic planning attempt exceeded its model deadline.',
                  attemptStartedAt: time(0),
                  modelHandedOffAt: time(4),
                  deadline: time(15),
                  failedAt: time(15),
                  attemptElapsedMs: 900000,
                  modelElapsedMs: 660000,
                  threadId: null,
                  runId: null,
                };
              }),
            },
          },
        },
      },
    };
    const commands: FactoryV2Command[] = [];
    const client = new FactoryClient(async (_path, init) => {
      if (init?.method !== 'POST') return json(board);
      const command: FactoryV2Command = JSON.parse(String(init.body));
      commands.push(command);
      return json({ commandId: command.commandId, state: 'succeeded', reasons: [] });
    });
    const user = userEvent.setup();
    render(<FactoryApp client={client} />);
    await user.click(await screen.findByRole('button', { name: 'Factory settings' }));
    const controls = within(screen.getByRole('dialog', { name: 'Factory controls' }));
    const paused = controls.getByRole('checkbox', { name: 'Pause new admissions' });
    const allowance = controls.getByRole('textbox', { name: 'Admission allowance' });
    const apply = controls.getByRole<HTMLButtonElement>('button', { name: 'Apply controls' });
    const form = requireFixture(apply.form, 'Factory controls form');
    await user.clear(allowance);
    await user.type(allowance, '12');
    await user.click(paused);
    expect(apply.disabled).toBe(true);
    fireEvent.submit(form);
    expect(commands).toHaveLength(0);

    await user.click(paused);
    expect(controls.getByText(/Acknowledge the planning failures before resuming/)).toBeTruthy();
    expect(apply.disabled).toBe(false);
    await user.click(apply);
    await controls.findByText('Command succeeded');
    expect(commands).toMatchObject([
      {
        kind: 'configure',
        payload: { paused: true, admissionAllowance: { kind: 'limited', maximum: 12 } },
      },
    ]);
  }
);
it(
  'discards a board response owned by a page lifetime before restoration',
  componentTests,
  async () => {
    const board = await sample();
    let reads = 0,
      late: (value: Response) => void = () => {
        throw new Error('No pending read');
      };
    const client = new FactoryClient(async () => {
      if (++reads === 2)
        return new Promise<Response>((resolve) => {
          late = resolve;
        });
      return json(board);
    });
    vi.useFakeTimers();
    await act(async () => {
      render(<FactoryApp client={client} />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(reads).toBe(2);
    act(() => window.dispatchEvent(new Event('pagehide')));
    await act(async () => {
      window.dispatchEvent(new Event('pageshow'));
    });
    expect(reads).toBe(3);
    const replaced = {
      ...board,
      meta: { ...board.meta, diagnostics: [{ code: 'old', message: 'Abandoned response' }] },
    };
    await act(async () => {
      late(json(replaced));
    });
    expect(screen.queryByText('Abandoned response')).toBeNull();
    expect(screen.getByText('Implement the command centre')).toBeTruthy();
  }
);
it('distinguishes complete empty data from unavailable coverage', componentTests, async () => {
  let board = await sample();
  board = { ...board, entities: { ...board.entities, items: {} } };
  const client = new FactoryClient(async () => json(board));
  render(<FactoryApp client={client} />);
  await screen.findByText('No work items.');
  board = {
    ...board,
    meta: {
      ...board.meta,
      coverage: {
        state: 'unavailable',
        reasons: [{ code: 'offline', message: 'GitHub unavailable' }],
        unresolvedIssueIds: [],
      },
    },
  };
  await act(async () => {
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pageshow'));
  });
  await screen.findByText('Work items unavailable. Check source coverage.');
  expect(
    screen.getByRole('button', { name: 'Highlight 0 items needing human attention' })
  ).toBeTruthy();
});
it.each(['network', '503', '500'] as const)(
  'keeps uncertain commands recoverable after %s without creating a new UUID',
  componentTests,
  async (failure) => {
    const board = await sample(),
      bodies: string[] = [];
    const client = new FactoryClient(async (path, init) => {
      if (init?.method === 'POST') {
        bodies.push(String(init.body));
        if (bodies.length === 1) {
          if (failure === 'network') throw new TypeError('Connection lost');
          return new Response(
            JSON.stringify({
              detail: 'Storage unavailable',
              retry: failure === '500' ? 'never' : 'later',
            }),
            {
              status: Number(failure),
            }
          );
        }
        return json({
          commandId: JSON.parse(bodies[0]).commandId,
          state: 'succeeded',
          reasons: [],
        });
      }
      if (String(path).includes('/commands/'))
        return new Response(JSON.stringify({ detail: 'Receipt not found' }), { status: 404 });
      return json(board);
    });
    const user = userEvent.setup();
    render(<FactoryApp client={client} />);
    await screen.findByText('Implement the command centre');
    await user.click(screen.getByRole('button', { name: 'Factory settings' }));
    await user.click(screen.getByRole('button', { name: 'Apply controls' }));
    const dialog = screen.getByRole('dialog', { name: 'Factory controls' });
    expect(dialog.textContent).toContain('Command uncertain');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Apply controls' }).disabled).toBe(
      true
    );
    await user.click(screen.getByRole('button', { name: 'Observe command receipt' }));
    await screen.findByText('Receipt not found');
    expect(bodies).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Retry same command' }));
    await screen.findByText('Command succeeded');
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toBe(bodies[0]);
  }
);

async function openExecutionSettings(
  settings: Pick<FactoryV2Snapshot['meta']['factory'], 'execution' | 'executionCatalog'>
) {
  const seed = await sample();
  const board: FactoryV2Snapshot = {
    ...seed,
    meta: { ...seed.meta, factory: { ...seed.meta.factory, ...settings } },
  };
  const commands: FactoryV2Command[] = [];
  const client = new FactoryClient(async (_path, init) => {
    if (init?.method !== 'POST') return json(board);
    const command: FactoryV2Command = JSON.parse(String(init.body));
    commands.push(command);
    return json({ commandId: command.commandId, state: 'succeeded', reasons: [] });
  });
  const user = userEvent.setup();
  render(<FactoryApp client={client} />);
  await user.click(await screen.findByRole('button', { name: 'Factory settings' }));
  return { user, commands };
}

it(
  'uses the selected catalog model choices and keeps them when saving a custom ID',
  componentTests,
  async () => {
    const { user, commands } = await openExecutionSettings({
      execution: { model: 'gpt-6.1-sol', effort: null, mode: null, permissionLevel: null },
      executionCatalog: {
        providers: [
          {
            id: 'codex',
            models: [
              { id: 'gpt-6.1-sol', efforts: ['minimal'], modes: ['standard'] },
              { id: 'gpt-6.1-astra', efforts: ['low', 'high'], modes: ['standard', 'fast'] },
            ],
            permissionLevels: ['auto', 'full-access'],
          },
        ],
      },
    });
    const model = screen.getByRole<HTMLInputElement>('combobox', { name: 'Model' });
    const effort = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Reasoning effort' });
    const mode = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Execution mode' });
    const permission = screen.getByRole<HTMLSelectElement>('combobox', {
      name: 'Permission level',
    });
    expect(Array.from(model.list?.options ?? [], (option) => option.value)).toEqual([
      'gpt-6.1-sol',
      'gpt-6.1-astra',
    ]);
    expect([effort.value, mode.value, permission.value]).toEqual(['', '', '']);
    await user.clear(model);
    await user.type(model, 'gpt-6.1-astra');
    await user.selectOptions(effort, 'high');
    await user.selectOptions(mode, 'Standard');
    expect(mode.value).toBe('standard');
    await user.selectOptions(mode, 'Fast');
    await user.selectOptions(permission, 'Automatic within sandbox');
    await user.clear(model);
    await user.type(model, 'gpt-6.2-sol');
    expect(effort.selectedOptions[0].textContent).toBe('high (verify on save)');
    expect(mode.selectedOptions[0].textContent).toBe('fast (verify on save)');
    await user.click(screen.getByRole('button', { name: 'Apply controls' }));
    await screen.findByText('Command succeeded');
    expect(commands).toMatchObject([
      {
        kind: 'configure',
        payload: {
          execution: {
            model: 'gpt-6.2-sol',
            effort: 'high',
            mode: 'fast',
            permissionLevel: 'auto',
          },
        },
      },
    ]);
  }
);

it(
  'retains unavailable execution choices for a known model until they are cleared',
  componentTests,
  async () => {
    const { user, commands } = await openExecutionSettings({
      execution: { model: 'known-model', effort: 'high', mode: 'fast', permissionLevel: 'auto' },
      executionCatalog: {
        providers: [
          {
            id: 'codex',
            models: [{ id: 'known-model', efforts: ['medium', 'low'], modes: ['standard'] }],
            permissionLevels: ['approval-required'],
          },
        ],
      },
    });
    const effort = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Reasoning effort' });
    const mode = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Execution mode' });
    const permission = screen.getByRole<HTMLSelectElement>('combobox', {
      name: 'Permission level',
    });
    expect(Array.from(effort.options, (option) => option.textContent)).toEqual([
      'Inherited/default',
      'high (unavailable)',
      'medium',
      'low',
    ]);
    expect(effort.value).toBe('high');
    expect(mode.selectedOptions[0].textContent).toBe('fast (unavailable)');
    expect(permission.selectedOptions[0].textContent).toBe('auto (unavailable)');
    await user.selectOptions(effort, 'Inherited/default');
    await user.selectOptions(mode, 'Inherited/default');
    await user.selectOptions(permission, 'Inherited/default');
    await user.click(screen.getByRole('button', { name: 'Apply controls' }));
    await screen.findByText('Command succeeded');
    expect(commands).toMatchObject([
      {
        kind: 'configure',
        payload: {
          execution: { model: 'known-model', effort: null, mode: null, permissionLevel: null },
        },
      },
    ]);
  }
);

it(
  'switches to Claude choices and saves the Claude provider with ultracode',
  componentTests,
  async () => {
    const { user, commands } = await openExecutionSettings({
      execution: { model: 'gpt-6.1-sol', effort: 'high', mode: 'fast', permissionLevel: 'auto' },
      executionCatalog: {
        providers: [
          {
            id: 'codex',
            models: [{ id: 'gpt-6.1-sol', efforts: ['high'], modes: ['standard', 'fast'] }],
            permissionLevels: ['auto', 'full-access'],
          },
          {
            id: 'claudeAgent',
            models: [
              {
                id: 'claude-opus-5-5',
                efforts: ['max', 'ultrathink'],
                modes: ['standard', 'fast'],
                ultracode: true,
              },
              { id: 'claude-sonnet-5-5', efforts: ['high'], modes: [] },
            ],
            permissionLevels: ['approval-required', 'auto'],
          },
        ],
      },
    });
    const execution = within(screen.getByRole('group', { name: 'Execution settings' }));
    const provider = execution.getByRole<HTMLSelectElement>('combobox', { name: 'Provider' });
    expect(Array.from(provider.options, (option) => option.textContent)).toEqual([
      'Codex',
      'Claude',
    ]);
    expect(execution.queryByRole('combobox', { name: 'Ultracode' })).toBeNull();
    await user.selectOptions(provider, 'Claude');
    const model = execution.getByRole<HTMLInputElement>('combobox', { name: 'Model' });
    expect(model.value).toBe('claude-opus-5-5');
    expect(Array.from(model.list?.options ?? [], (option) => option.value)).toEqual([
      'claude-opus-5-5',
      'claude-sonnet-5-5',
    ]);
    const effort = execution.getByRole<HTMLSelectElement>('combobox', { name: 'Reasoning effort' });
    const mode = execution.getByRole<HTMLSelectElement>('combobox', { name: 'Execution mode' });
    const ultracode = execution.getByRole<HTMLSelectElement>('combobox', { name: 'Ultracode' });
    const permission = execution.getByRole<HTMLSelectElement>('combobox', {
      name: 'Permission level',
    });
    expect([effort.value, mode.value, ultracode.value, permission.value]).toEqual([
      '',
      '',
      '',
      'auto',
    ]);
    await user.selectOptions(effort, 'ultrathink');
    await user.selectOptions(mode, 'Fast');
    await user.selectOptions(ultracode, 'On');
    await user.click(screen.getByRole('button', { name: 'Apply controls' }));
    await screen.findByText('Command succeeded');
    expect(commands).toMatchObject([
      {
        kind: 'configure',
        payload: {
          execution: {
            provider: 'claudeAgent',
            model: 'claude-opus-5-5',
            effort: 'ultrathink',
            mode: 'fast',
            ultracode: true,
            permissionLevel: 'auto',
          },
        },
      },
    ]);
  }
);

const bothProviders: NonNullable<FactoryV2Snapshot['meta']['factory']['executionCatalog']> = {
  providers: [
    {
      id: 'codex',
      models: [{ id: 'gpt-6.1-sol', efforts: ['high'], modes: ['standard', 'fast'] }],
      permissionLevels: ['auto', 'full-access'],
    },
    {
      id: 'claudeAgent',
      models: [{ id: 'claude-opus-5-5', efforts: ['max'], modes: ['fast'], ultracode: true }],
      permissionLevels: ['auto'],
    },
  ],
};

it(
  'switches from Claude back to Codex without carrying Claude-only choices',
  componentTests,
  async () => {
    const { user, commands } = await openExecutionSettings({
      execution: {
        provider: 'claudeAgent',
        model: 'claude-opus-5-5',
        effort: 'max',
        mode: 'fast',
        ultracode: true,
        permissionLevel: 'auto',
      },
      executionCatalog: bothProviders,
    });
    const execution = within(screen.getByRole('group', { name: 'Execution settings' }));
    await user.selectOptions(execution.getByRole('combobox', { name: 'Provider' }), 'Codex');
    expect(execution.queryByRole('combobox', { name: 'Ultracode' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Apply controls' }));
    await screen.findByText('Command succeeded');
    expect(commands[0].kind === 'configure' && commands[0].payload.execution).toEqual({
      provider: 'codex',
      model: 'gpt-6.1-sol',
      effort: null,
      mode: null,
      permissionLevel: 'auto',
    });
  }
);

it(
  'sends no execution change after switching the default provider away and back',
  componentTests,
  async () => {
    const { user, commands } = await openExecutionSettings({
      execution: { model: 'gpt-6.1-sol', effort: null, mode: null, permissionLevel: null },
      executionCatalog: bothProviders,
    });
    const execution = within(screen.getByRole('group', { name: 'Execution settings' }));
    const provider = execution.getByRole('combobox', { name: 'Provider' });
    await user.selectOptions(provider, 'Claude');
    await user.selectOptions(provider, 'Codex');
    await user.click(screen.getByRole('button', { name: 'Apply controls' }));
    await screen.findByText('Command succeeded');
    expect(commands).toHaveLength(1);
    expect(commands[0].payload).not.toHaveProperty('execution');
  }
);

it('marks a saved provider that T3 no longer offers as unavailable', componentTests, async () => {
  await openExecutionSettings({
    execution: {
      provider: 'claudeAgent',
      model: 'claude-opus-5-5',
      effort: null,
      mode: null,
      ultracode: false,
      permissionLevel: null,
    },
    executionCatalog: {
      providers: [
        {
          id: 'codex',
          models: [{ id: 'gpt-6.1-sol', efforts: [], modes: [] }],
          permissionLevels: ['auto'],
        },
      ],
    },
  });
  const execution = within(screen.getByRole('group', { name: 'Execution settings' }));
  const provider = execution.getByRole<HTMLSelectElement>('combobox', { name: 'Provider' });
  expect(provider.selectedOptions[0].textContent).toBe('Claude (unavailable)');
  const ultracode = execution.getByRole<HTMLSelectElement>('combobox', { name: 'Ultracode' });
  expect(ultracode.selectedOptions[0].textContent).toBe('off (verify on save)');
});

it(
  'switches to Antigravity choices, clears unsupported provider options, and saves Antigravity',
  componentTests,
  async () => {
    const { user, commands } = await openExecutionSettings({
      execution: {
        provider: 'claudeAgent',
        model: 'claude-opus-5-5',
        effort: 'max',
        mode: 'fast',
        ultracode: true,
        permissionLevel: 'auto',
      },
      executionCatalog: {
        providers: [
          ...bothProviders.providers,
          {
            id: 'antigravity',
            models: [
              { id: 'gemini-4-neon', efforts: ['low', 'medium', 'high', 'xhigh'], modes: [] },
              { id: 'gemini-pro-orchestrator-neon', efforts: [], modes: [] },
            ],
            permissionLevels: ['approval-required', 'auto-accept-edits', 'full-access'],
          },
        ],
      },
    });
    const execution = within(screen.getByRole('group', { name: 'Execution settings' }));
    const provider = execution.getByRole<HTMLSelectElement>('combobox', { name: 'Provider' });
    expect(Array.from(provider.options, (option) => option.textContent)).toEqual([
      'Codex',
      'Claude',
      'Antigravity',
    ]);
    await user.selectOptions(provider, 'Antigravity');
    expect(execution.queryByRole('combobox', { name: 'Ultracode' })).toBeNull();
    const model = execution.getByRole<HTMLInputElement>('combobox', { name: 'Model' });
    expect(model.value).toBe('gemini-4-neon');
    expect(Array.from(model.list?.options ?? [], (option) => option.value)).toEqual([
      'gemini-4-neon',
      'gemini-pro-orchestrator-neon',
    ]);
    const effort = execution.getByRole<HTMLSelectElement>('combobox', { name: 'Reasoning effort' });
    const mode = execution.getByRole<HTMLSelectElement>('combobox', { name: 'Execution mode' });
    const permission = execution.getByRole<HTMLSelectElement>('combobox', {
      name: 'Permission level',
    });
    expect(Array.from(mode.options, (option) => option.textContent)).toEqual(['Inherited/default']);
    expect([effort.value, mode.value, permission.value]).toEqual(['', '', '']);
    await user.selectOptions(effort, 'xhigh');
    await user.selectOptions(permission, 'Automatically approve edits');
    await user.click(screen.getByRole('button', { name: 'Apply controls' }));
    await screen.findByText('Command succeeded');
    expect(commands[0].kind === 'configure' && commands[0].payload.execution).toEqual({
      provider: 'antigravity',
      model: 'gemini-4-neon',
      effort: 'xhigh',
      mode: null,
      permissionLevel: 'auto-accept-edits',
    });
  }
);

it('marks an unavailable saved Antigravity provider in Settings', componentTests, async () => {
  await openExecutionSettings({
    execution: {
      provider: 'antigravity',
      model: 'gemini-4-neon',
      effort: 'high',
      mode: null,
      permissionLevel: 'full-access',
    },
    executionCatalog: {
      providers: [
        {
          id: 'codex',
          models: [{ id: 'gpt-6.1-sol', efforts: [], modes: [] }],
          permissionLevels: ['auto'],
        },
      ],
    },
  });
  const execution = within(screen.getByRole('group', { name: 'Execution settings' }));
  const provider = execution.getByRole<HTMLSelectElement>('combobox', { name: 'Provider' });
  expect(provider.selectedOptions[0].textContent).toBe('Antigravity (unavailable)');
});

it('keeps scheduling editable when execution choices are unavailable', componentTests, async () => {
  const { user, commands } = await openExecutionSettings({
    execution: { model: 'saved-model', effort: 'high', mode: 'fast', permissionLevel: 'auto' },
    executionCatalog: undefined,
  });
  const execution = within(screen.getByRole('group', { name: 'Execution settings' }));
  expect(execution.getByRole('status').textContent).toMatch(/Execution choices are unavailable/);
  const model = execution.getByRole<HTMLInputElement>('combobox', { name: 'Model' });
  const effort = execution.getByRole<HTMLSelectElement>('combobox', { name: 'Reasoning effort' });
  const mode = execution.getByRole<HTMLSelectElement>('combobox', { name: 'Execution mode' });
  const permission = execution.getByRole<HTMLSelectElement>('combobox', {
    name: 'Permission level',
  });
  expect([model.disabled, effort.disabled, mode.disabled, permission.disabled]).toEqual([
    true,
    true,
    true,
    true,
  ]);
  expect(model.value).toBe('saved-model');
  expect(effort.selectedOptions[0].textContent).toBe('high (verify on save)');
  expect(mode.selectedOptions[0].textContent).toBe('fast (verify on save)');
  expect(permission.selectedOptions[0].textContent).toBe('auto (unavailable)');
  const concurrency = screen.getByRole('textbox', { name: 'Concurrency' });
  await user.clear(concurrency);
  await user.type(concurrency, '3');
  await user.click(screen.getByRole('button', { name: 'Apply controls' }));
  await screen.findByText('Command succeeded');
  expect(commands).toMatchObject([
    { kind: 'configure', payload: { concurrency: { kind: 'limited', maximum: 3 } } },
  ]);
  expect(commands[0].payload).not.toHaveProperty('execution');
});
it(
  'saves an observed CI check and removes the rule after the check disappears',
  componentTests,
  async () => {
    const app = fakeV2Server({ epoch: 'ignored-check-settings' });
    let showChecks = true;
    const client = () =>
      new FactoryClient(async (path, init) => {
        const response = await app.inject({
          url: String(path),
          method: init?.method === 'POST' ? 'POST' : 'GET',
          headers: Object.fromEntries(new Headers(init?.headers)),
          payload: typeof init?.body === 'string' ? init.body : undefined,
        });
        if (!showChecks && String(path) === '/api/v2/board' && response.statusCode === 200) {
          const board = response.json<FactoryV2Snapshot>();
          return json({
            ...board,
            entities: { ...board.entities, pullRequests: {} },
          });
        }
        return new Response(response.body || null, {
          status: response.statusCode,
          headers: { 'content-type': 'application/json' },
        });
      });
    const user = userEvent.setup();
    const open = async () => {
      await user.click(await screen.findByRole('button', { name: 'Factory settings' }));
      return within(screen.getByRole('group', { name: 'Ignored CI checks' }));
    };
    try {
      const seed = (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
      const pull = Object.values(seed.entities.pullRequests).find(
        (pr) => pr.checks.state === 'known' && pr.checks.value.groups.length > 0
      );
      if (pull?.checks.state !== 'known') throw new Error('Expected an observed check');
      const name = pull.checks.value.groups[0].name;
      const first = render(<FactoryApp client={client()} />);
      const initial = await open();
      await user.selectOptions(initial.getByLabelText('Observed check'), name);
      await user.click(initial.getByRole('button', { name: 'Add rule' }));
      await user.click(screen.getByRole('button', { name: 'Apply controls' }));
      await screen.findByText('Command succeeded', {}, { timeout: 5000 });
      first.unmount();

      showChecks = false;
      const second = render(<FactoryApp client={client()} />);
      const retained = await open();
      await user.click(retained.getByRole('button', { name: `Remove ${name}` }));
      await user.click(screen.getByRole('button', { name: 'Apply controls' }));
      await screen.findByText('Command succeeded', {}, { timeout: 5000 });
      second.unmount();

      render(<FactoryApp client={client()} />);
      const cleared = await open();
      expect(cleared.queryByRole('button', { name: `Remove ${name}` })).toBeNull();
    } finally {
      await app.close();
    }
  }
);

it(
  'reserves the command across competing operations in the same React turn',
  componentTests,
  async () => {
    const board = await sample();
    const action = board.entities.actions['action:preview'];
    let finishPost: (response: Response) => void = () => {
      throw new Error('Expected a pending command request');
    };
    const postResponse = new Promise<Response>((resolve) => {
      finishPost = resolve;
    });
    const posted: FactoryV2Command[] = [];
    const client = new FactoryClient(async (_path, init) => {
      if (init?.method !== 'POST') return json(board);
      posted.push(JSON.parse(String(init.body)));
      return postResponse;
    });
    const { result } = renderHook(() => useFactory(client));
    await waitFor(() => expect(result.current.board).toBeDefined());

    let submission: Promise<void> | undefined;
    await act(async () => {
      submission = result.current.submit(action, { kind: 'preview-plan', payload: {} });
      await result.current.observe();
    });
    expect(posted).toHaveLength(1);
    expect(result.current.busy).toBe(true);
    expect(result.current.commandError).toBe('');

    await act(async () => {
      finishPost(
        json({
          commandId: posted[0].commandId,
          version: '1',
          actionId: action.id,
          state: 'succeeded',
          acceptedAt: '2026-01-01T00:00:00.000Z',
          completedAt: '2026-01-01T00:00:01.000Z',
          reasons: [],
          result: null,
          resultingCursor: null,
        } satisfies FactoryV2CommandReceipt)
      );
      await submission;
    });
    expect(result.current.receipt).toMatchObject({
      commandId: posted[0].commandId,
      state: 'succeeded',
    });
    expect(result.current.busy).toBe(false);
    expect(result.current.commandError).toBe('');
  }
);

it('allows a fresh command after a definitive stale-action rejection', componentTests, async () => {
  const board = await sample(),
    bodies: string[] = [];
  const client = new FactoryClient(async (_path, init) => {
    if (init?.method !== 'POST') return json(board);
    bodies.push(String(init.body));
    if (bodies.length === 1)
      return new Response(JSON.stringify({ detail: 'Action changed', retry: 'refresh' }), {
        status: 412,
      });
    return json({ commandId: JSON.parse(bodies[1]).commandId, state: 'succeeded', reasons: [] });
  });
  const user = userEvent.setup();
  render(<FactoryApp client={client} />);
  await screen.findByText('Implement the command centre');
  await user.click(screen.getByRole('button', { name: 'Factory settings' }));
  await user.click(screen.getByRole('button', { name: 'Apply controls' }));
  await screen.findByText('Action changed');
  expect(screen.queryByRole('button', { name: 'Retry same command' })).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Apply controls' }).disabled).toBe(
    false
  );
  await user.click(screen.getByRole('button', { name: 'Apply controls' }));
  await screen.findByText('Command succeeded');
  expect(bodies).toHaveLength(2);
  expect(JSON.parse(bodies[1]).commandId).not.toBe(JSON.parse(bodies[0]).commandId);
});

it(
  'starts a fresh session when another issue is opened in the floating Start panel',
  componentTests,
  async () => {
    const seed = await sample();
    const first = seed.entities.issues['issue:1001'];
    const firstItem = seed.entities.items['item:1001'];
    const firstAction = seed.entities.actions['action:start-1001'];
    if (first.metadata.state !== 'known') throw new Error('Expected known first issue');
    const second = {
      ...first,
      id: 'issue:9999',
      number: 9999,
      metadata: {
        ...first.metadata,
        value: { ...first.metadata.value, title: 'Another ready issue' },
      },
    } satisfies typeof first;
    const secondAction = {
      ...firstAction,
      id: 'action:start-9999',
      targetId: second.id,
    } satisfies typeof firstAction;
    const board = {
      ...seed,
      entities: {
        ...seed.entities,
        issues: { ...seed.entities.issues, [second.id]: second },
        actions: { ...seed.entities.actions, [secondAction.id]: secondAction },
        items: {
          ...seed.entities.items,
          'item:9999': {
            ...firstItem,
            id: 'item:9999',
            subject: { kind: 'issue', issueId: second.id },
            actionIds: [secondAction.id],
          },
        },
      },
    } satisfies FactoryV2Snapshot;
    const commands: string[] = [];
    const client = new FactoryClient(async (path, init) => {
      if (init?.method === 'POST') {
        commands.push(String(init.body));
        return json({
          commandId: JSON.parse(String(init.body)).commandId,
          state: 'succeeded',
          reasons: [],
        });
      }
      const url = new URL(String(path), 'http://controlled.invalid');
      if (url.pathname.endsWith('/issues/search')) {
        const query = url.searchParams.get('q') ?? '';
        return json({
          apiVersion: 2,
          query,
          coverage: board.meta.coverage,
          nextPageToken: null,
          sources: board.entities.sources,
          users: board.entities.users,
          labels: board.entities.labels,
          repositories: board.entities.repositories,
          hits:
            query === '9999'
              ? [{ issue: second, startAction: secondAction }]
              : [{ issue: first, startAction: firstAction }],
        } satisfies import('@wallpaperdb/factory-http-contract').FactoryV2IssueSearch);
      }
      return json(board);
    });
    const user = userEvent.setup();
    render(<FactoryApp client={client} />);
    await user.click(
      await screen.findByRole('group', { name: 'Select Add a searchable issue list' })
    );
    await user.click(screen.getByRole('button', { name: 'Start issue' }));
    await user.click(
      await screen.findByRole('button', { name: '#1001 Add a searchable issue list' })
    );
    await user.type(screen.getByLabelText('Execution context'), 'Only for the first issue');
    await user.click(screen.getByRole('button', { name: 'Start issue' }));
    expect(screen.getByLabelText<HTMLTextAreaElement>('Execution context').value).toBe(
      'Only for the first issue'
    );
    await user.click(screen.getByRole('group', { name: 'Select Another ready issue' }));
    await user.click(screen.getByRole('button', { name: 'Start issue' }));
    expect(screen.getByLabelText<HTMLInputElement>('Search issues').value).toBe('9999');
    expect(screen.getByLabelText<HTMLTextAreaElement>('Execution context').value).toBe('');
    expect(screen.queryByRole('button', { name: 'Start selected issue' })).toBeNull();
    await user.click(await screen.findByRole('button', { name: '#9999 Another ready issue' }));
    await user.type(screen.getByLabelText('Execution context'), 'Only for the second issue');
    await user.click(screen.getByRole('button', { name: 'Start selected issue' }));
    await screen.findByText('Command succeeded');
    expect(commands).toHaveLength(1);
    expect(JSON.parse(commands[0])).toMatchObject({
      actionId: 'action:start-9999',
      payload: { context: 'Only for the second issue' },
    });
  }
);

it(
  'refreshes Start authorization after controls change while preserving the context draft',
  componentTests,
  async () => {
    const server = fakeV2Server({ epoch: 'start-authorization' });
    const commands: import('@wallpaperdb/factory-http-contract').FactoryV2Command[] = [];
    const startStatuses: number[] = [];
    const client = new FactoryClient(async (path, init) => {
      const url = new URL(String(path), 'http://controlled.invalid');
      if (init?.method === 'POST') commands.push(JSON.parse(String(init.body)));
      const response = await server.inject({
        method: init?.method === 'POST' ? 'POST' : 'GET',
        url: url.pathname + url.search,
        headers: Object.fromEntries(new Headers(init?.headers)),
        payload: init?.body ? String(init.body) : undefined,
      });
      if (init?.method === 'POST' && JSON.parse(String(init.body)).kind === 'start')
        startStatuses.push(response.statusCode);
      return new Response(response.body || null, {
        status: response.statusCode,
        headers: {
          'content-type': 'application/json',
          ...(response.headers.etag ? { etag: String(response.headers.etag) } : {}),
        },
      });
    });
    // Advance receipt and search clocks explicitly through the React workflow interface.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const click = async (element: HTMLElement) => {
      await act(async () => {
        fireEvent.click(element);
      });
    };
    try {
      await act(async () => {
        render(<FactoryApp client={client} />);
      });
      await act(async () => vi.advanceTimersByTimeAsync(0));
      await click(screen.getByRole('group', { name: 'Select Add a searchable issue list' }));
      await click(screen.getByRole('button', { name: 'Start issue' }));
      await act(async () => vi.advanceTimersByTimeAsync(200));
      await click(screen.getByRole('button', { name: '#1001 Add a searchable issue list' }));
      fireEvent.change(screen.getByLabelText('Execution context'), {
        target: { value: 'Keep this reviewed scope' },
      });
      await click(screen.getByRole('button', { name: 'Ⅱ Pause' }));
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      const resume = screen.getByRole<HTMLButtonElement>('button', { name: '▶ Resume' });
      expect(resume.disabled).toBe(false);
      await click(resume);
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      const pause = screen.getByRole<HTMLButtonElement>('button', { name: 'Ⅱ Pause' });
      expect(pause.disabled).toBe(false);
      expect(screen.getByLabelText<HTMLTextAreaElement>('Execution context').value).toBe(
        'Keep this reviewed scope'
      );
      expect(screen.queryByRole('button', { name: 'Start selected issue' })).toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(200));
      await click(screen.getByRole('button', { name: '#1001 Add a searchable issue list' }));
      await click(screen.getByRole('button', { name: 'Start selected issue' }));
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      expect(screen.getByText('Command succeeded')).toBeTruthy();
      expect(startStatuses).toEqual([202]);
      expect(commands.filter((command) => command.kind === 'start')).toEqual([
        expect.objectContaining({ payload: { context: 'Keep this reviewed scope' } }),
      ]);
    } finally {
      cleanup();
      await server.close();
    }
  }
);

it(
  'retains a Start selection when issue metadata changes without changing its action',
  componentTests,
  async () => {
    let board = await sample();
    const initialIssue = board.entities.issues['issue:1001'];
    if (initialIssue.metadata.state !== 'known') throw new Error('Expected known sample issue');
    const startAction = board.entities.actions['action:start-1001'];
    let posts = 0;
    const client = new FactoryClient(async (path, init) => {
      if (init?.method === 'POST') posts++;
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
          hits: [{ issue: board.entities.issues[initialIssue.id], startAction }],
        } satisfies import('@wallpaperdb/factory-http-contract').FactoryV2IssueSearch);
      return json(board);
    });
    const user = userEvent.setup();
    render(<FactoryApp client={client} />);
    await user.click(
      await screen.findByRole('group', { name: 'Select Add a searchable issue list' })
    );
    await user.click(screen.getByRole('button', { name: 'Start issue' }));
    await user.click(
      await screen.findByRole('button', { name: '#1001 Add a searchable issue list' })
    );
    await user.type(screen.getByLabelText('Execution context'), 'Retain the selected scope');
    act(() => window.dispatchEvent(new Event('pagehide')));
    vi.useFakeTimers();
    board = {
      ...board,
      entities: {
        ...board.entities,
        issues: {
          ...board.entities.issues,
          [initialIssue.id]: {
            ...initialIssue,
            version: 'changed-title',
            metadata: {
              ...initialIssue.metadata,
              value: { ...initialIssue.metadata.value, title: 'Updated searchable issue' },
            },
          },
        },
      },
    };
    await act(async () => window.dispatchEvent(new Event('pageshow')));
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(screen.getByRole('group', { name: 'Select Updated searchable issue' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Start selected issue' })).toBeTruthy();
    expect(screen.getByLabelText<HTMLTextAreaElement>('Execution context').value).toBe(
      'Retain the selected scope'
    );
    expect(posts).toBe(0);
  }
);

it(
  'keeps a valid later-page Start selection when an index change resets pagination',
  componentTests,
  async () => {
    const seed = await sample();
    const template = seed.entities.issues['issue:1001'];
    if (template.metadata.state !== 'known') throw new Error('Expected known sample issue');
    const issues: Record<keyof FactoryV2Snapshot['entities']['issues'], typeof template> = {};
    const actions = { ...seed.entities.actions };
    for (let number = 2000; number < 2025; number++) {
      const id: keyof typeof issues = `issue:page-${number}`;
      issues[id] = {
        ...template,
        id,
        number,
        metadata: {
          ...template.metadata,
          value: { ...template.metadata.value, title: `Issue ${number}` },
        },
      };
      const actionId: keyof typeof actions = `action:page-${number}`;
      actions[actionId] = {
        ...seed.entities.actions['action:start-1001'],
        id: actionId,
        targetId: id,
      };
    }
    let board: FactoryV2Snapshot = {
      ...seed,
      entities: {
        ...seed.entities,
        issues,
        actions,
        items: {},
        relationships: {},
        stacks: {},
        jobs: {},
        threads: {},
      },
    };
    const pages: (string | null)[] = [];
    const client = new FactoryClient(async (path) => {
      const url = new URL(String(path), 'http://controlled.invalid');
      if (url.pathname.endsWith('/issues/search')) {
        const page = url.searchParams.get('pageToken');
        pages.push(page);
        const matches = Object.values(board.entities.issues).sort((a, b) => a.number - b.number);
        const offset = page ? 20 : 0;
        return json({
          apiVersion: 2,
          query: url.searchParams.get('q') ?? '',
          coverage: board.meta.coverage,
          sources: board.entities.sources,
          users: board.entities.users,
          labels: board.entities.labels,
          repositories: board.entities.repositories,
          nextPageToken: offset ? null : 'page-two',
          hits: matches.slice(offset, offset + 20).map((issue) => ({
            issue,
            startAction: board.entities.actions[`action:page-${issue.number}`],
          })),
        } satisfies import('@wallpaperdb/factory-http-contract').FactoryV2IssueSearch);
      }
      return json(board);
    });
    vi.useFakeTimers();
    await act(async () => {
      render(<FactoryApp client={client} />);
    });
    fireEvent.click(screen.getByRole('button', { name: '+ Start issue' }));
    await act(async () => vi.advanceTimersByTimeAsync(200));
    fireEvent.click(screen.getByRole('button', { name: 'Next results' }));
    await act(async () => vi.advanceTimersByTimeAsync(200));
    fireEvent.click(screen.getByRole('button', { name: '#2024 Issue 2024' }));
    fireEvent.change(screen.getByLabelText('Execution context'), {
      target: { value: 'Preserve this selected scope' },
    });
    act(() => window.dispatchEvent(new Event('pagehide')));
    board = {
      ...board,
      entities: {
        ...board.entities,
        issues: {
          ...board.entities.issues,
          'issue:page-2000': { ...board.entities.issues['issue:page-2000'], version: 'unrelated' },
        },
      },
    };
    await act(async () => window.dispatchEvent(new Event('pageshow')));
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(pages).toContain('page-two');
    expect(pages.at(-1)).toBeNull();
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Start selected issue' }).disabled
    ).toBe(false);
    expect(screen.getByLabelText<HTMLTextAreaElement>('Execution context').value).toBe(
      'Preserve this selected scope'
    );
  }
);

it.each(['same action', 'different action ID', 'different action version', 'no hit'] as const)(
  'revalidates a search-only Start selection after a board refresh with %s',
  componentTests,
  async (refresh) => {
    let board = await sample();
    const boardIssue = board.entities.issues['issue:1001'];
    if (boardIssue.metadata.state !== 'known') throw new Error('Expected known sample issue');
    const issue = {
      ...boardIssue,
      id: 'issue:search-only',
      number: 9999,
      metadata: {
        ...boardIssue.metadata,
        value: { ...boardIssue.metadata.value, title: 'Search-only issue' },
      },
    } satisfies typeof boardIssue;
    const boardAction = board.entities.actions['action:start-1001'];
    const selectedAction = {
      ...boardAction,
      id: 'action:search-only-start',
      targetId: issue.id,
      availability: {
        state: 'available',
        precondition: 'selected-search-precondition',
        validUntil: null,
      },
    } satisfies typeof boardAction;
    let hits: FactoryV2IssueSearch['hits'] = [{ issue, startAction: selectedAction }];
    const commands: FactoryV2Command[] = [];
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
          hits,
        } satisfies FactoryV2IssueSearch);
      return json(board);
    });
    vi.useFakeTimers();
    await act(async () => {
      render(<FactoryApp client={client} />);
    });
    fireEvent.click(screen.getByRole('button', { name: '+ Start issue' }));
    await act(async () => vi.advanceTimersByTimeAsync(150));
    fireEvent.click(screen.getByRole('button', { name: '#9999 Search-only issue' }));
    act(() => window.dispatchEvent(new Event('pagehide')));
    board = {
      ...board,
      entities: {
        ...board.entities,
        issues: {
          ...board.entities.issues,
          [boardIssue.id]: { ...boardIssue, version: 'refreshed-board-issue' },
        },
      },
    };
    const refreshedIssue = {
      ...issue,
      version: 'refreshed-search-issue',
      metadata: {
        ...issue.metadata,
        value: { ...issue.metadata.value, title: 'Updated search-only issue' },
      },
    };
    const refreshedAction = {
      ...selectedAction,
      id: refresh === 'different action ID' ? 'action:replacement' : selectedAction.id,
      version: refresh === 'different action version' ? 'replacement' : selectedAction.version,
    } satisfies typeof boardAction;
    hits = refresh === 'no hit' ? [] : [{ issue: refreshedIssue, startAction: refreshedAction }];
    await act(async () => window.dispatchEvent(new Event('pageshow')));
    const context = screen.getByLabelText<HTMLTextAreaElement>('Execution context');
    fireEvent.change(context, { target: { value: 'Scope edited during refresh' } });
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Start selected issue' }).disabled
    ).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(150));
    expect(context.value).toBe('Scope edited during refresh');
    if (refresh === 'same action') {
      expect(screen.getByText('Start #9999 · Updated search-only issue')).toBeTruthy();
      const start = screen.getByRole<HTMLButtonElement>('button', { name: 'Start selected issue' });
      expect(start.disabled).toBe(false);
      await act(async () => {
        fireEvent.click(start);
      });
      expect(commands).toEqual([
        expect.objectContaining({
          kind: 'start',
          actionId: selectedAction.id,
          precondition: 'selected-search-precondition',
          payload: { context: 'Scope edited during refresh' },
        }),
      ]);
    } else {
      expect(screen.queryByRole('button', { name: 'Start selected issue' })).toBeNull();
      expect(commands).toEqual([]);
    }
  }
);

it.each(['constructor', 'toString', '__proto__'])(
  'uses the hidden fallback icon for %s',
  componentTests,
  (kind) => {
    const { container } = render(<Icon kind={kind} />);
    const icon = container.querySelector('svg[aria-hidden="true"]');
    expect(icon).not.toBeNull();
    expect(
      Array.from(icon?.children ?? [], (child) => [child.localName, child.getAttribute('r')])
    ).toEqual([
      ['circle', '9'],
      ['circle', '2'],
    ]);
  }
);

it.each(['passed', 'running', 'queued', 'failed', 'skipped', 'neutral', 'unknown'] as const)(
  'displays current-head %s checks without tested-base metadata',
  componentTests,
  async (state) => {
    const board = await sample();
    const pr = board.entities.pullRequests['pr:2003'];
    if (pr.checks.state !== 'known') throw new Error('Expected known checks');
    const aggregate =
      state === 'passed' || state === 'failed' || state === 'unknown' ? state : 'pending';
    const observed: FactoryV2Snapshot = {
      ...board,
      entities: {
        ...board.entities,
        pullRequests: {
          ...board.entities.pullRequests,
          [pr.id]: {
            ...pr,
            checks: {
              ...pr.checks,
              value: {
                ...pr.checks.value,
                state: aggregate,
                comparison: { ...pr.checks.value.comparison, baseOid: null, baseRef: null },
                groups: [{ ...pr.checks.value.groups[0], state, url: null }],
              },
            },
          },
        },
      },
    };
    render(<FactoryApp client={new FactoryClient(async () => json(observed))} />);
    const card = await screen.findByRole('group', { name: 'Select Expose observation metadata' });
    const checks = within(card).getByLabelText(`Checks: ${aggregate}. Current head`);
    expect(checks.querySelector(`.cc-check.${state} svg`)).toBeTruthy();
    expect(within(checks).getByRole('img').getAttribute('aria-label')).toContain(`${state} ·`);
  }
);

it(
  'keeps visible partial checks in provider order and only links HTTP destinations',
  componentTests,
  async () => {
    const seed = await sample();
    const pr = seed.entities.pullRequests['pr:2003'];
    if (pr.checks.state !== 'known') throw new Error('Expected known sample checks');
    const [ci, browser, coverage] = pr.checks.value.groups;
    const board: FactoryV2Snapshot = {
      ...seed,
      meta: {
        ...seed.meta,
        factory: { ...seed.meta.factory, ignoredCiChecks: [browser.name] },
      },
      entities: {
        ...seed.entities,
        pullRequests: {
          ...seed.entities.pullRequests,
          [pr.id]: {
            ...pr,
            checks: {
              ...pr.checks,
              value: {
                ...pr.checks.value,
                comparison: { ...pr.checks.value.comparison, headOid: 'previous-head' },
                complete: false,
                groups: [{ ...coverage, url: 'ftp://example.invalid/coverage' }, browser, ci],
              },
            },
          },
        },
      },
    };
    render(<FactoryApp client={new FactoryClient(async () => json(board))} />);
    const card = await screen.findByRole('group', { name: 'Select Expose observation metadata' });
    const checks = within(card).getByLabelText('Checks: passed. Previous head');
    const coverageTip = 'Coverage · passed · 1/1 · required · Previous head · Partial checks';
    const ciTip = 'CI · passed · 1/1 · required · Previous head · Partial checks';
    const mark = within(checks).getByRole('img', { name: coverageTip });
    const link = within(checks).getByRole('link', { name: ciTip });
    expect(Array.from(checks.children)).toEqual([mark, link]);
    expect(link.getAttribute('href')).toBe('https://example.invalid/checks/2003/0');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noreferrer');
    expect(mark.querySelector('.cc-check.unknown')?.getAttribute('data-tip')).toBe(coverageTip);
    expect(link.querySelector('.cc-check.unknown')?.getAttribute('data-tip')).toBe(ciTip);
    expect(mark.querySelector('svg circle[r="2"]')).toBeTruthy();
    expect(link.querySelector('svg circle[r="2"]')).toBeTruthy();
  }
);

it.each([
  {
    observation: 'unavailable',
    checksLabel: 'Checks unknown',
    checkMark: 'Checks unknown',
    reviewMark: 'Reviews unknown',
    symbol: '?',
  },
  {
    observation: 'known but empty',
    checksLabel: 'Checks: passed. Current head',
    checkMark: 'Checks: passed',
    reviewMark: 'Reviews: required',
    symbol: '—',
  },
])(
  'shows $observation check and review evidence with distinct markers',
  componentTests,
  async (scenario) => {
    const seed = await sample();
    const pr = seed.entities.pullRequests['pr:2003'];
    if (pr.checks.state !== 'known' || pr.reviews.state !== 'known')
      throw new Error('Expected known sample evidence');
    const unavailable = {
      state: 'unknown' as const,
      sourceId: pr.checks.sourceId,
      reason: 'Observation unavailable',
    };
    const board: FactoryV2Snapshot = {
      ...seed,
      meta: {
        ...seed.meta,
        factory: {
          ...seed.meta.factory,
          ignoredCiChecks: pr.checks.value.groups.map((group) => group.name),
        },
      },
      entities: {
        ...seed.entities,
        pullRequests: {
          ...seed.entities.pullRequests,
          [pr.id]: {
            ...pr,
            checks: scenario.observation === 'unavailable' ? unavailable : pr.checks,
            reviews:
              scenario.observation === 'unavailable'
                ? unavailable
                : { ...pr.reviews, value: { ...pr.reviews.value, reviewers: [] } },
          },
        },
      },
    };
    render(<FactoryApp client={new FactoryClient(async () => json(board))} />);
    const card = await screen.findByRole('group', { name: 'Select Expose observation metadata' });
    const checks = within(card).getByRole('group', { name: scenario.checksLabel });
    const check = within(checks).getByRole('img', { name: scenario.checkMark });
    const review = within(card).getByRole('img', { name: scenario.reviewMark });
    expect(Array.from(checks.children)).toEqual([check]);
    expect(check.textContent).toBe(scenario.symbol);
    expect(review.textContent).toBe(scenario.symbol);
    expect(check.getAttribute('data-tip')).toBe(scenario.checkMark);
    expect(review.getAttribute('data-tip')).toBe(scenario.reviewMark);
  }
);

it('keeps failed checks and detail check names visible without URLs', componentTests, async () => {
  let board = await sample();
  const pr = board.entities.pullRequests['pr:2003'];
  if (pr.checks.state !== 'known') throw new Error('Expected known sample checks');
  board = {
    ...board,
    meta: {
      ...board.meta,
      factory: {
        ...board.meta.factory,
        ignoredCiChecks: ['Check without a provider link'],
      },
    },
    entities: {
      ...board.entities,
      pullRequests: {
        ...board.entities.pullRequests,
        [pr.id]: {
          ...pr,
          checks: {
            ...pr.checks,
            value: {
              ...pr.checks.value,
              state: 'failed',
              groups: [{ ...pr.checks.value.groups[0], state: 'failed', url: null }],
            },
          },
        },
      },
    },
  };
  const client = new FactoryClient(async (path) =>
    String(path).includes('/items/')
      ? json({
          apiVersion: 2,
          itemId: 'item:1003',
          itemVersion: '1',
          observedAt: board.committedAt,
          questions: [],
          checkRuns: {
            state: 'known',
            sourceId: 'source:github',
            observedAt: board.committedAt,
            value: [
              {
                id: 'check-no-url',
                groupId: 'ci',
                name: 'Check without a provider link',
                url: null,
                comparison: { headOid: 'previous-head', baseOid: null, baseRef: null },
                state: 'failed',
                startedAt: null,
                completedAt: null,
              },
            ],
          },
        })
      : json(board)
  );
  const user = userEvent.setup();
  render(<FactoryApp client={client} />);
  const checks = await screen.findByLabelText('Checks: failed. Current head');
  expect(checks.querySelector('.cc-check.failed svg')).toBeTruthy();
  await user.click(
    await screen.findByRole('group', { name: 'Select Expose observation metadata' })
  );
  await user.click(screen.getByRole('button', { name: 'Details' }));
  const check = await screen.findByText('Check without a provider link');
  expect(check.closest('a')).toBeNull();
  expect(check.closest('li')?.textContent).toContain('Ignored for CI');
  expect(check.closest('li')?.textContent).toContain('Previous head');
});

it(
  'shows the reviewer with the partial head-only evidence in Details',
  componentTests,
  async () => {
    const seed = await sample();
    const pr = seed.entities.pullRequests['pr:2003'];
    if (pr.reviews.state !== 'known') throw new Error('Expected sampled review evidence');
    const item = seed.entities.items['item:1003'];
    const reviewer = seed.entities.users['user:demo'];
    const avatarUrl = 'https://example.invalid/reviewer.png';
    const board: FactoryV2Snapshot = {
      ...seed,
      entities: {
        ...seed.entities,
        users: { ...seed.entities.users, [reviewer.id]: { ...reviewer, avatarUrl } },
        pullRequests: {
          ...seed.entities.pullRequests,
          [pr.id]: {
            ...pr,
            reviews: {
              ...pr.reviews,
              value: {
                ...pr.reviews.value,
                comparison: { ...pr.reviews.value.comparison, baseOid: null, baseRef: null },
                complete: false,
              },
            },
          },
        },
      },
    };
    const client = new FactoryClient(async (path) =>
      String(path).includes('/items/')
        ? json({
            apiVersion: 2,
            itemId: item.id,
            itemVersion: item.version,
            observedAt: board.committedAt,
            questions: [],
            checkRuns: { state: 'unknown', sourceId: 'source:github', reason: 'Not observed.' },
          })
        : json(board)
    );
    const user = userEvent.setup();
    render(<FactoryApp client={client} />);
    await user.click(
      await screen.findByRole('group', { name: 'Select Expose observation metadata' })
    );
    await user.click(screen.getByRole('button', { name: 'Details' }));

    const panel = within(screen.getByRole('dialog', { name: 'Work item details' }));
    const summary = within(
      panel.getByTitle('required. Head-only evidence; tested base unknown. Partial reviews')
    );
    expect(summary.getByText('Head-only evidence; tested base unknown')).toBeTruthy();
    expect(summary.getByRole('img', { name: 'demo-reviewer' }).getAttribute('src')).toBe(avatarUrl);
  }
);

it(
  'shows unavailable prerequisite metadata and its verification reason in Details',
  componentTests,
  async () => {
    const seed = await sample();
    const prerequisite = seed.entities.issues['issue:1002'];
    const relationship = seed.entities.relationships['relationship:blocker'];
    const item = seed.entities.items['item:1007'];
    if (relationship.kind !== 'prerequisite') throw new Error('Expected a prerequisite relation');
    const reason = 'Current-tree prerequisite verification is unavailable.';
    const board: FactoryV2Snapshot = {
      ...seed,
      entities: {
        ...seed.entities,
        issues: {
          ...seed.entities.issues,
          [prerequisite.id]: {
            ...prerequisite,
            metadata: {
              state: 'unknown',
              sourceId: 'source:github',
              reason: 'Referenced issue metadata has not been collected.',
            },
          },
        },
        relationships: {
          ...seed.entities.relationships,
          [relationship.id]: {
            ...relationship,
            satisfaction: { state: 'unknown', reasons: [{ code: 'unverified', message: reason }] },
          },
        },
        items: {
          ...seed.entities.items,
          [item.id]: { ...item, actionIds: [...item.actionIds, 'action:start-1007'] },
        },
      },
    };
    const client = new FactoryClient(async (path) =>
      String(path).includes('/items/')
        ? json({
            apiVersion: 2,
            itemId: item.id,
            itemVersion: item.version,
            observedAt: board.committedAt,
            questions: [],
            checkRuns: {
              state: 'unknown',
              sourceId: 'source:github',
              reason: 'Check runs not observed.',
            },
          })
        : json(board)
    );
    const user = userEvent.setup();
    render(<FactoryApp client={client} />);
    await user.click(
      await screen.findByRole('group', { name: 'Select Publish after prerequisites' })
    );
    await user.click(screen.getByRole('button', { name: 'Details' }));
    const panel = within(screen.getByRole('dialog', { name: 'Work item details' }));
    const linkless = panel.getByText('#1002 Title unavailable');
    expect(linkless.closest('a')).toBeNull();
    expect(linkless.closest('li')?.textContent).toContain(reason);
    expect(panel.queryByRole('button', { name: 'Start issue' })).toBeNull();
    await panel.findByText('Check runs unavailable: Check runs not observed.');
  }
);

it.each([
  { head: 'current', previousBase: false, qualifier: 'Current comparison', approved: true },
  { head: 'previous', previousBase: false, qualifier: 'Previous comparison', approved: false },
  { head: 'unknown', previousBase: false, qualifier: 'Reviewed head unknown', approved: false },
  { head: 'current', previousBase: true, qualifier: 'Previous comparison', approved: false },
])(
  'qualifies an approval for $head head and previous base $previousBase',
  componentTests,
  async (scenario) => {
    const seed = await sample(),
      pr = seed.entities.pullRequests['pr:2003'];
    if (pr.metadata.state !== 'known' || pr.reviews.state !== 'known')
      throw new Error('Expected current PR metadata and reviews');
    const comparison = pr.metadata.value.comparison;
    const board: FactoryV2Snapshot = {
      ...seed,
      entities: {
        ...seed.entities,
        pullRequests: {
          ...seed.entities.pullRequests,
          [pr.id]: {
            ...pr,
            reviews: {
              ...pr.reviews,
              value: {
                ...pr.reviews.value,
                comparison: scenario.previousBase
                  ? { ...comparison, baseOid: 'previous-base' }
                  : comparison,
                reviewers: [
                  {
                    userId: 'user:demo',
                    state: 'approved',
                    submittedAt: null,
                    reviewedHeadOid:
                      scenario.head === 'unknown'
                        ? null
                        : scenario.head === 'previous'
                          ? 'previous-head'
                          : comparison.headOid,
                  },
                ],
              },
            },
          },
        },
      },
    };
    render(<FactoryApp client={new FactoryClient(async () => json(board))} />);
    const reviewer = await screen.findByLabelText(
      `demo-reviewer · approved · ${scenario.qualifier}`
    );
    expect(!!reviewer.querySelector('b.approved')).toBe(scenario.approved);
  }
);

it(
  'shows ordered partial review evidence with avatar and missing-user fallbacks',
  componentTests,
  async () => {
    const seed = await sample();
    const pr = seed.entities.pullRequests['pr:2003'];
    if (pr.reviews.state !== 'known') throw new Error('Expected known sample reviews');
    const [review] = pr.reviews.value.reviewers;
    const user = seed.entities.users['user:demo'];
    const avatarUrl = 'https://example.invalid/avatar';
    const board: FactoryV2Snapshot = {
      ...seed,
      entities: {
        ...seed.entities,
        users: { ...seed.entities.users, [user.id]: { ...user, avatarUrl } },
        pullRequests: {
          ...seed.entities.pullRequests,
          [pr.id]: {
            ...pr,
            reviews: {
              ...pr.reviews,
              value: {
                ...pr.reviews.value,
                complete: false,
                reviewers: [{ ...review, userId: 'user:missing' }, review],
              },
            },
          },
        },
      },
    };
    render(<FactoryApp client={new FactoryClient(async () => json(board))} />);
    const card = await screen.findByRole('group', { name: 'Select Expose observation metadata' });
    const reviewers = within(card).getAllByRole('img', { name: /Partial reviews$/ });
    const labels = [
      'Unknown reviewer · requested · Current comparison · Partial reviews',
      'demo-reviewer · requested · Current comparison · Partial reviews',
    ];
    expect(reviewers.map((mark) => mark.getAttribute('aria-label'))).toEqual(labels);
    expect(reviewers.map((mark) => mark.getAttribute('data-tip'))).toEqual(labels);
    expect(reviewers[0].textContent).toBe('?·');
    expect(within(reviewers[1]).getByAltText('demo-reviewer').getAttribute('src')).toBe(avatarUrl);
  }
);

it(
  'retains supported browser links when native T3 links are unavailable',
  componentTests,
  async () => {
    const board = await sample(),
      client = new FactoryClient(async () => json(board));
    const user = userEvent.setup();
    render(<FactoryApp client={client} />);
    await screen.findByRole('group', { name: 'Select Implement the command centre' });
    const initial = screen
      .getAllByRole('link', { name: /T3 ·/ })
      .map((a) => a.getAttribute('href'));
    await user.click(screen.getByRole('button', { name: 'Factory settings' }));
    await user.selectOptions(screen.getByLabelText('T3 link destination'), 'native');
    await user.click(screen.getByRole('button', { name: 'Close Factory controls' }));
    const fallback = screen
      .getAllByRole('link', { name: /T3 ·/ })
      .map((a) => a.getAttribute('href'));
    expect(fallback).toEqual(initial);
  }
);

it(
  'rejects zero controls before POST while preserving the unlimited option',
  componentTests,
  async () => {
    const board = await sample(),
      posts: string[] = [];
    const client = new FactoryClient(async (_path, init) => {
      if (init?.method === 'POST') {
        posts.push(String(init.body));
        return json({ commandId: 'receipt', state: 'succeeded', reasons: [] });
      }
      return json(board);
    });
    const user = userEvent.setup();
    render(<FactoryApp client={client} />);
    await screen.findByText('Implement the command centre');
    await user.click(screen.getByRole('button', { name: 'Factory settings' }));
    const input = screen.getByLabelText('Concurrency');
    await user.clear(input);
    await user.type(input, '0');
    await user.click(screen.getByRole('button', { name: 'Apply controls' }));
    expect(posts).toHaveLength(0);
    await screen.findByText(/positive whole numbers/);
    await user.clear(input);
    await user.click(screen.getByRole('button', { name: 'Apply controls' }));
    expect(JSON.parse(posts[0]).payload.concurrency).toEqual({ kind: 'unlimited' });
  }
);

it(
  'pauses hidden-tab polling and immediately refreshes when visible again',
  componentTests,
  async () => {
    const board = await sample();
    let reads = 0,
      hidden = false;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    const client = new FactoryClient(async () => {
      reads++;
      return json(board);
    });
    vi.useFakeTimers();
    await act(async () => {
      render(<FactoryApp client={client} />);
    });
    expect(reads).toBe(1);
    act(() => {
      hidden = true;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(reads).toBe(1);
    await act(async () => {
      hidden = false;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(reads).toBe(2);
  }
);

async function multiJobBoard(kind: 'resume' | 'cancel'): Promise<FactoryV2Snapshot> {
  const board = await sample(),
    item = board.entities.items['item:1006'];
  if (item.subject.kind !== 'pull-request') throw new Error('Expected PR item');
  const first = board.entities.actions[`action:${kind}-1005`];
  return {
    ...board,
    entities: {
      ...board.entities,
      jobs: {
        ...board.entities.jobs,
        'job:second': {
          ...board.entities.jobs['job:1005'],
          id: 'job:second',
          issueId: 'issue:1006',
          pullRequestId: 'pr:2006',
          progress: 'Second worker',
        },
      },
      actions: {
        ...board.entities.actions,
        [`action:${kind}-second`]: {
          ...first,
          id: `action:${kind}-second`,
          targetId: 'job:second',
          availability: { state: 'available', precondition: 'second-original', validUntil: null },
        },
      },
      items: {
        ...board.entities.items,
        [item.id]: {
          ...item,
          subject: { ...item.subject, issueIds: ['issue:1005', 'issue:1006'] },
          jobIds: ['job:1005', 'job:second'],
          actionIds: [first.id, `action:${kind}-second`],
        },
      },
    },
  };
}
it(
  'offers visible manual Retry with the displayed failed-attempt token and blocks repeated clicks',
  componentTests,
  async () => {
    const initial = await sample();
    const item = initial.entities.items['item:1002'];
    const board: FactoryV2Snapshot = {
      ...initial,
      entities: {
        ...initial.entities,
        jobs: {
          ...initial.entities.jobs,
          'job:1002': {
            ...initial.entities.jobs['job:1002'],
            version: 'failed-job-v1',
            activity: 'manual-recovery',
            occupiesCapacity: false,
            progress: 'Implementation finished without a validated success receipt.',
            execution: {
              state: 'known',
              value: { state: 'finished', runId: 'failed-run-1' },
              sourceId: 'source:factory',
              observedAt: initial.committedAt,
            },
          },
        },
        items: {
          ...initial.entities.items,
          [item.id]: {
            ...item,
            status: {
              code: 'manual-recovery',
              label: 'manual recovery',
              active: false,
              since: null,
            },
            attention: {
              state: 'required',
              sourceIds: ['source:factory'],
              reasons: [
                {
                  code: 'manual-recovery',
                  message: 'Implementation finished without a validated success receipt.',
                  actionIds: ['action:retry-failed'],
                },
              ],
            },
            actionIds: ['action:retry-failed'],
          },
        },
        actions: {
          ...initial.entities.actions,
          'action:retry-failed': {
            id: 'action:retry-failed',
            version: 'failed-action-v1',
            kind: 'retry',
            targetId: 'job:1002',
            availability: {
              state: 'available',
              precondition: 'displayed-failed-attempt-v1',
              validUntil: null,
            },
          },
        },
      },
    };
    const posts: string[] = [];
    let finish: () => void = () => {
      throw new Error('Retry was not submitted');
    };
    const client = new FactoryClient(async (_path, init) => {
      if (init?.method !== 'POST') return json(board);
      posts.push(String(init.body));
      return new Promise<Response>((resolve) => {
        finish = () =>
          resolve(
            json({
              commandId: 'manual-retry',
              state: 'rejected',
              reasons: [{ code: 'occupied', message: 'No worker capacity remains.' }],
            })
          );
      });
    });
    const user = userEvent.setup();
    render(<FactoryApp client={client} />);
    await user.click(
      await screen.findByRole('group', { name: 'Select Implement the command centre' })
    );
    const retry = screen.getByRole<HTMLButtonElement>('button', { name: 'Retry' });
    expect(retry.textContent).toContain('Retry');
    expect(retry.title).toMatch(/fresh context and a clean checkout at the original base/i);
    await user.click(retry);
    expect(retry.disabled).toBe(true);
    fireEvent.click(retry);
    expect(posts).toHaveLength(1);
    expect(JSON.parse(posts[0])).toMatchObject({
      kind: 'retry',
      payload: {},
      actionId: 'action:retry-failed',
      precondition: 'displayed-failed-attempt-v1',
    });
    await act(async () => finish());
    await screen.findByText('No worker capacity remains.');
    expect(retry.disabled).toBe(false);
  }
);

it('submits the exact clicked resume action on a multi-job PR', componentTests, async () => {
  const board = await multiJobBoard('resume'),
    posts: string[] = [];
  const client = new FactoryClient(async (_path, init) => {
    if (init?.method === 'POST') {
      posts.push(String(init.body));
      return json({ commandId: 'receipt', state: 'succeeded', reasons: [] });
    }
    return json(board);
  });
  const user = userEvent.setup();
  render(<FactoryApp client={client} />);
  await user.click(await screen.findByRole('group', { name: 'Select Recover conflicts' }));
  await user.click(screen.getAllByRole('button', { name: /^Resume job/ })[1]);
  expect(JSON.parse(posts[0])).toMatchObject({
    actionId: 'action:resume-second',
    precondition: 'second-original',
  });
});
it(
  'preserves the chosen cancel action and precondition while confirmation is open',
  componentTests,
  async () => {
    let board = await multiJobBoard('cancel');
    const posts: string[] = [];
    const client = new FactoryClient(async (_path, init) => {
      if (init?.method === 'POST') {
        posts.push(String(init.body));
        return json({ commandId: 'receipt', state: 'succeeded', reasons: [] });
      }
      return json(board);
    });
    const user = userEvent.setup();
    render(<FactoryApp client={client} />);
    await user.click(await screen.findByRole('group', { name: 'Select Recover conflicts' }));
    await user.click(screen.getAllByRole('button', { name: /^Cancel job/ })[1]);
    const item = board.entities.items['item:1006'];
    board = {
      ...board,
      entities: {
        ...board.entities,
        items: {
          ...board.entities.items,
          [item.id]: { ...item, version: 'new', actionIds: ['action:cancel-1005'] },
        },
      },
    };
    act(() => window.dispatchEvent(new Event('pagehide')));
    await act(async () => {
      window.dispatchEvent(new Event('pageshow'));
    });
    await user.click(screen.getByRole('button', { name: 'Confirm cancellation' }));
    expect(JSON.parse(posts[0])).toMatchObject({
      actionId: 'action:cancel-second',
      precondition: 'second-original',
    });
  }
);
it.each([
  { key: 'Enter', input: '{Enter}' },
  { key: 'Space', input: ' ' },
])('locks Canvas card selection with $key', componentTests, async ({ input }) => {
  const board = await sample();
  const user = userEvent.setup();
  render(<FactoryApp client={new FactoryClient(async () => json(board))} />);

  const card = await screen.findByRole('group', { name: 'Select Add a searchable issue list' });
  act(() => card.focus());
  await user.keyboard(input);
  const fit = screen.getByRole('button', { name: 'Fit all nodes' });
  act(() => fit.focus());

  expect(document.activeElement).toBe(fit);
  const selection = screen.getByRole('toolbar', { name: 'Selected item actions' });
  expect(within(selection).getByRole('link', { name: '#1001' }).getAttribute('href')).toBe(
    'https://example.invalid/factory/issues/1001'
  );
});

it(
  'shows both relationship directions initially and restores both when the active filter is clicked again',
  componentTests,
  async () => {
    let board = await sample();
    const edge = board.entities.relationships['relationship:blocker'];
    if (edge.kind !== 'prerequisite') throw new Error('Expected prerequisite');
    board = {
      ...board,
      entities: {
        ...board.entities,
        relationships: {
          ...board.entities.relationships,
          'relationship:middle': {
            ...edge,
            id: 'relationship:middle',
            prerequisiteIssueId: 'issue:1003',
            dependantIssueId: 'issue:1002',
          },
        },
      },
    };
    const user = userEvent.setup();
    render(<FactoryApp client={new FactoryClient(async () => json(board))} />);
    const activeJob = await screen.findByRole('group', {
      name: 'Select Implement the command centre',
    });
    const statusColor = '#83aff0';
    const expectedBorder = document.createElement('div').style;
    expectedBorder.borderColor = statusColor;
    await user.click(screen.getByRole('group', { name: 'Select Add a searchable issue list' }));
    expect(activeJob.classList.contains('cc-dimmed')).toBe(true);
    expect(activeJob.style.borderColor).toBe('');
    expect(activeJob.style.getPropertyValue('--cc-status-color')).toBe(statusColor);

    await user.click(screen.getByRole('group', { name: 'Select Publish after prerequisites' }));
    expect(activeJob.classList.contains('cc-related')).toBe(true);
    expect(activeJob.style.borderColor).toBe(expectedBorder.borderColor);
    expect(activeJob.style.getPropertyValue('--cc-status-color')).toBe(statusColor);

    await user.click(activeJob);
    expect(activeJob.classList.contains('cc-selected')).toBe(true);
    expect(activeJob.style.borderColor).toBe('');
    expect(activeJob.style.getPropertyValue('--cc-status-color')).toBe(statusColor);
    const filter = screen.getByRole('button', { name: 'Highlight prerequisites' });
    expect(filter.textContent).toContain('1 prerequisites');
    expect(filter.getAttribute('aria-pressed')).toBe('false');
    expect(document.querySelectorAll('.cc-item.cc-selected,.cc-item.cc-related')).toHaveLength(3);
    await user.click(filter);
    expect(filter.getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelectorAll('.cc-item.cc-selected,.cc-item.cc-related')).toHaveLength(2);
    await user.click(filter);
    expect(filter.getAttribute('aria-pressed')).toBe('false');
    expect(document.querySelectorAll('.cc-item.cc-selected,.cc-item.cc-related')).toHaveLength(3);
  }
);
it.each(['transitive', 'all'])(
  'highlights visible work through context-only prerequisites in %s mode',
  componentTests,
  async (mode) => {
    const seed = await sample(),
      edge = seed.entities.relationships['relationship:blocker'];
    if (edge.kind !== 'prerequisite') throw new Error('Expected prerequisite');
    const board: FactoryV2Snapshot = {
      ...seed,
      entities: {
        ...seed.entities,
        items: {
          'item:1001': seed.entities.items['item:1001'],
          'item:1002': seed.entities.items['item:1002'],
        },
        issues: {
          ...seed.entities.issues,
          'issue:bridge': {
            ...seed.entities.issues['issue:1001'],
            id: 'issue:bridge',
            number: 999,
          },
        },
        stacks: {},
        relationships: {
          'relationship:context-first': {
            ...edge,
            id: 'relationship:context-first',
            prerequisiteIssueId: 'issue:1001',
            dependantIssueId: 'issue:bridge',
          },
          'relationship:context-second': {
            ...edge,
            id: 'relationship:context-second',
            prerequisiteIssueId: 'issue:bridge',
            dependantIssueId: 'issue:1002',
          },
        },
      },
    };
    const user = userEvent.setup();
    render(<FactoryApp client={new FactoryClient(async () => json(board))} />);
    const first = await screen.findByRole('group', { name: 'Select Add a searchable issue list' }),
      last = screen.getByRole('group', { name: 'Select Implement the command centre' });
    await user.click(first);
    expect(screen.getByRole('button', { name: 'Highlight dependants' }).textContent).toContain(
      '0 dependants'
    );
    expect(last.classList.contains('cc-dimmed')).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Factory settings' }));
    await user.selectOptions(screen.getByLabelText('Relationship depth'), mode);
    await user.click(screen.getByRole('button', { name: 'Close Factory controls' }));
    await user.click(first);
    expect(screen.getByRole('button', { name: 'Highlight dependants' }).textContent).toContain(
      '1 dependants'
    );
    expect(last.classList.contains('cc-related')).toBe(true);
    expect(last.classList.contains('cc-dimmed')).toBe(false);
    expect(document.querySelectorAll('.cc-item')).toHaveLength(2);
    await user.click(last);
    expect(screen.getByRole('button', { name: 'Highlight prerequisites' }).textContent).toContain(
      '1 prerequisites'
    );
    expect(first.classList.contains('cc-related')).toBe(true);
  }
);
it('reveals collapsed items when attention highlighting is enabled', componentTests, async () => {
  const board = await sample(),
    user = userEvent.setup();
  render(<FactoryApp client={new FactoryClient(async () => json(board))} />);
  await screen.findByRole('group', { name: 'Select Implement the command centre' });
  const collapse = screen.getAllByRole('button', { name: /^Collapse all/ });
  await user.click(collapse[1]);
  await user.click(collapse[2]);
  await waitFor(() =>
    expect(screen.queryByRole('group', { name: 'Select Reconcile a paused worker' })).toBeNull()
  );
  await user.click(
    screen.getByRole('button', { name: 'Highlight 2 items needing human attention' })
  );
  await screen.findByRole('group', { name: 'Select Reconcile a paused worker' });
  expect(document.querySelectorAll('.cc-item.cc-selected,.cc-item.cc-related')).toHaveLength(2);
});
it.each([
  { preferNative: false, web: null },
  { preferNative: true, web: 'https://example.invalid/planner' },
])(
  'keeps the planner thread accessible with native preference $preferNative and web URL $web',
  componentTests,
  async ({ preferNative, web }) => {
    let board = await sample();
    const thread = board.entities.threads['thread:1002'];
    if (thread.metadata.state !== 'known') throw new Error('Expected thread metadata');
    const planner = {
      ...thread,
      metadata: {
        ...thread.metadata,
        value: { ...thread.metadata.value, webUrl: web, nativeUrl: 't3code://threads/env/planner' },
      },
    };
    const attempt = {
      id: 'plan:links',
      version: '1',
      startedAt: board.committedAt,
      deadline: board.committedAt,
      finishedAt: board.committedAt,
      phase: 'succeeded',
      progress: 'Advisory only',
      threadId: thread.id,
      basis: {
        boardCursor: board.cursor,
        inputVersion: '1',
        controlVersion: board.meta.factory.version,
      },
      applicability: 'current',
      result: { selected: [], deferred: [], rejected: [] },
    } satisfies import('@wallpaperdb/factory-http-contract').FactoryV2PlanDetails['attempt'];
    board = {
      ...board,
      meta: { ...board.meta, currentPlanId: attempt.id },
      entities: { ...board.entities, plans: { [attempt.id]: attempt } },
    };
    const details = {
      apiVersion: 2,
      attempt,
      entities: {
        repositories: board.entities.repositories,
        issues: board.entities.issues,
        labels: board.entities.labels,
        users: board.entities.users,
        sources: board.entities.sources,
        threads: { [planner.id]: planner },
      },
    };
    const client = new FactoryClient(async (path) =>
      json(String(path).includes('/plans/') ? details : board)
    );
    const user = userEvent.setup();
    render(<FactoryApp client={client} />);
    await screen.findByText('Implement the command centre');
    if (preferNative) {
      await user.click(screen.getByRole('button', { name: 'Factory settings' }));
      await user.selectOptions(screen.getByLabelText('T3 link destination'), 'native');
      await user.click(screen.getByRole('button', { name: 'Close Factory controls' }));
    }
    await user.click(screen.getByRole('button', { name: '◇ Preview plan' }));
    const link = await screen.findByRole('link', { name: /Planner in T3/ });
    expect(link.getAttribute('href')).toBe('t3code://threads/env/planner');
  }
);

it(
  'draws plan dependencies between selected issues while retaining outside dependencies in the text',
  componentTests,
  async () => {
    const seed = await sample();
    const attempt = {
      id: 'plan:dependencies',
      version: '1',
      startedAt: seed.committedAt,
      deadline: null,
      finishedAt: seed.committedAt,
      phase: 'succeeded',
      progress: 'Planning completed',
      threadId: null,
      basis: {
        boardCursor: seed.cursor,
        inputVersion: '1',
        controlVersion: seed.meta.factory.version,
      },
      applicability: 'current',
      result: {
        selected: [
          {
            issueId: 'issue:1001',
            reason: 'Finish the search experience',
            includeCodeFromIssues: ['issue:1002', 'issue:1007'],
          },
          {
            issueId: 'issue:1002',
            reason: 'Provide the command surface',
            includeCodeFromIssues: [],
          },
        ],
        deferred: [],
        rejected: [{ issueId: 'issue:1005', reason: 'Needs an operator decision' }],
      },
    } satisfies import('@wallpaperdb/factory-http-contract').FactoryV2PlanDetails['attempt'];
    const board: FactoryV2Snapshot = {
      ...seed,
      meta: { ...seed.meta, currentPlanId: attempt.id },
      entities: { ...seed.entities, plans: { [attempt.id]: attempt } },
    };
    const client = new FactoryClient(async (path) =>
      json(
        String(path).includes('/plans/')
          ? { apiVersion: 2, attempt, entities: board.entities }
          : board
      )
    );
    const user = userEvent.setup();
    render(<FactoryApp client={client} />);
    await user.click(await screen.findByRole('button', { name: '◇ Preview plan' }));

    const dialog = screen.getByRole('dialog', { name: 'Plan preview' });
    const panel = within(dialog);
    await panel.findByRole('heading', { name: 'Proposed work' });
    expect(panel.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      '#1001 Add a searchable issue listFinish the search experience',
      '#1002 Implement the command centreProvide the command surface',
    ]);
    const graph = dialog.querySelector('.fc-plan-graph svg');
    expect(graph?.getAttribute('aria-hidden')).toBe('true');
    expect(
      Array.from(graph?.querySelectorAll('path[marker-end]') ?? [], (edge) =>
        edge.getAttribute('d')
      )
    ).toEqual(['M480 30H510V130H480']);
    expect(
      panel.getByText(
        'Include code from: #1002 Implement the command centre, #1007 Publish after prerequisites'
      )
    ).toBeTruthy();
    expect(
      panel.getByText('#1005 Reconcile a paused worker · Needs an operator decision')
    ).toBeTruthy();
  }
);

it(
  'refreshes an open plan when the same attempt completes and its applicability changes',
  componentTests,
  async () => {
    let board = await sample();
    let attempt: import('@wallpaperdb/factory-http-contract').FactoryV2PlanDetails['attempt'] = {
      id: 'plan:progress',
      version: '1',
      startedAt: board.committedAt,
      deadline: board.committedAt,
      finishedAt: null,
      phase: 'discovery',
      progress: 'Gathering current issues',
      threadId: null,
      basis: {
        boardCursor: board.cursor,
        inputVersion: '1',
        controlVersion: board.meta.factory.version,
      },
      applicability: 'unknown',
      result: null,
    };
    const publish = () => {
      board = {
        ...board,
        meta: { ...board.meta, currentPlanId: attempt.id },
        entities: { ...board.entities, plans: { [attempt.id]: attempt } },
      };
    };
    publish();
    let reads = 0;
    const client = new FactoryClient(async (path) => {
      if (!String(path).includes('/plans/')) return json(board);
      reads++;
      return json({ apiVersion: 2, attempt, entities: board.entities });
    });
    const restorePage = () =>
      act(async () => {
        window.dispatchEvent(new Event('pagehide'));
        window.dispatchEvent(new Event('pageshow'));
      });
    const user = userEvent.setup();
    render(<FactoryApp client={client} />);
    await screen.findByText('Implement the command centre');
    await user.click(screen.getByRole('button', { name: '◇ Preview plan' }));
    await screen.findByText('Gathering current issues');
    await restorePage();
    expect(reads).toBe(1);

    attempt = {
      ...attempt,
      version: '2',
      phase: 'succeeded',
      progress: 'Planning completed',
      finishedAt: board.committedAt,
      applicability: 'current',
      result: { selected: [], rejected: [], deferred: [] },
    };
    publish();
    await restorePage();
    await screen.findByText('Planning completed');
    expect(screen.getByText('Proposed work')).toBeTruthy();
    expect(screen.getByText('Applicability: current')).toBeTruthy();
    expect(reads).toBe(2);

    attempt = { ...attempt, version: '3', applicability: 'stale' };
    publish();
    await restorePage();
    await screen.findByText('Applicability: stale');
    expect(reads).toBe(3);
  }
);

it(
  'dismisses an open labels tooltip when its work item disappears from a fresh snapshot',
  componentTests,
  async () => {
    let board = await sample();
    const issue = board.entities.issues['issue:1002'];
    if (issue.metadata.state !== 'known') throw new Error('Expected issue metadata');
    const label = board.entities.labels['label:infrastructure'];
    board = {
      ...board,
      entities: {
        ...board.entities,
        issues: {
          ...board.entities.issues,
          [issue.id]: {
            ...issue,
            metadata: {
              ...issue.metadata,
              value: {
                ...issue.metadata.value,
                labelIds: ['label:infrastructure', 'label:second', 'label:third'],
              },
            },
          },
        },
        labels: {
          ...board.entities.labels,
          'label:second': { ...label, id: 'label:second', name: 'Second label' },
          'label:third': { ...label, id: 'label:third', name: 'Third label' },
        },
      },
    };
    const user = userEvent.setup();
    render(<FactoryApp client={new FactoryClient(async () => json(board))} />);
    const overflow = await screen.findByText('+1');
    await user.hover(overflow);
    await screen.findByRole('tooltip');
    const items = { ...board.entities.items };
    delete items['item:1002'];
    board = { ...board, entities: { ...board.entities, items } };
    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
      window.dispatchEvent(new Event('pageshow'));
    });
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(screen.getByText('Add a searchable issue list')).toBeTruthy();
  }
);
it(
  'collapses and expands Unclassified work through the global canvas controls',
  componentTests,
  async () => {
    const seed = await sample(),
      board = {
        ...seed,
        entities: {
          ...seed.entities,
          items: {
            ...seed.entities.items,
            'item:1007': { ...seed.entities.items['item:1007'], section: 'unclassified' as const },
          },
        },
      };
    const user = userEvent.setup();
    render(<FactoryApp client={new FactoryClient(async () => json(board))} />);
    await screen.findByRole('group', { name: 'Select Publish after prerequisites' });
    await user.click(screen.getByRole('button', { name: 'Collapse all sections' }));
    expect(screen.queryByRole('group', { name: 'Select Publish after prerequisites' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Expand all sections' }));
    expect(screen.getByRole('group', { name: 'Select Publish after prerequisites' })).toBeTruthy();
  }
);

it(
  'keeps unknown labels distinct from an observed empty list on a known PR',
  componentTests,
  async () => {
    const seed = await sample(),
      issue = seed.entities.issues['issue:1003'];
    const board = {
      ...seed,
      entities: {
        ...seed.entities,
        issues: {
          ...seed.entities.issues,
          [issue.id]: {
            ...issue,
            metadata: {
              state: 'unknown' as const,
              sourceId: issue.metadata.sourceId,
              reason: 'Temporarily unavailable',
            },
          },
        },
      },
    };
    render(<FactoryApp client={new FactoryClient(async () => json(board))} />);
    const card = await screen.findByRole('group', { name: 'Select Expose observation metadata' });
    expect(card.textContent).toContain('Labels unavailable');
  }
);
it.each([
  { kind: 'github', refresh: 'idle', expired: true, observed: true, warning: true },
  { kind: 't3', refresh: 'failed', expired: false, observed: true, warning: true },
  { kind: 't3', refresh: 'unavailable', expired: false, observed: false, warning: true },
  { kind: 'github', refresh: 'idle', expired: false, observed: true, warning: false },
] as const)(
  'qualifies attention on the board for $kind $refresh, expired $expired',
  componentTests,
  async ({ kind, refresh, expired, observed, warning }) => {
    const now = Date.UTC(2026, 10, 10, 12);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    const seed = await sample(),
      source = Object.values(seed.entities.sources).find((s) => s.kind === kind);
    if (!source) throw new Error('Expected provider source');
    const observedAt = new Date(now - 60000).toISOString();
    const board: FactoryV2Snapshot = {
      ...seed,
      entities: {
        ...seed.entities,
        sources: {
          ...seed.entities.sources,
          [source.id]: {
            ...source,
            refresh,
            observedAt: observed ? observedAt : null,
            staleAt: observed ? new Date(now + (expired ? -1 : 60000)).toISOString() : null,
            failure: refresh === 'failed' ? { code: 'provider', message: 'Refresh failed' } : null,
          },
        },
      },
    };
    render(<FactoryApp client={new FactoryClient(async () => json(board))} />);
    await screen.findByText('Implement the command centre');
    const toggle = screen.getByRole('button', {
      name: 'Highlight 2 items needing human attention',
    });
    expect(screen.queryByRole('button', { name: 'Refresh observations' })).toBeNull();
    if (!warning) {
      expect(screen.queryByText('Attention count may be outdated')).toBeNull();
      expect(toggle.getAttribute('aria-describedby')).toBeNull();
      return;
    }
    const status = screen.getByText('Attention count may be outdated').closest('[role="status"]');
    if (!status) throw new Error('Expected the attention qualification status');
    expect(status.textContent).toContain('Attention count may be outdated');
    expect(status.textContent).toContain(kind);
    expect(toggle.textContent).toContain(observed ? 'as of' : 'source unavailable');
    if (observed) expect(toggle.querySelector('time')?.getAttribute('datetime')).toBe(observedAt);
    expect(toggle.getAttribute('aria-describedby')).toBe(status.id);
    if (observed) expect(status.querySelector('time')?.getAttribute('datetime')).toBe(observedAt);
    else {
      expect(status.textContent).toContain('unobserved');
      expect(status.querySelector('time')).toBeNull();
    }
    expect(screen.queryByText(/Showing last-known board/)).toBeNull();
  }
);
it(
  'dates attention by the oldest affected observation rather than publication or a healthy source',
  componentTests,
  async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 10, 10, 12));
    const seed = await sample();
    const board: FactoryV2Snapshot = {
      ...seed,
      entities: {
        ...seed.entities,
        sources: Object.fromEntries(
          Object.entries(seed.entities.sources).map(([id, source]) => [
            id,
            {
              ...source,
              observedAt:
                source.kind === 'github'
                  ? '2026-11-10T11:58:00.000Z'
                  : source.kind === 't3'
                    ? '2026-11-10T11:59:00.000Z'
                    : '2026-11-10T11:00:00.000Z',
              staleAt: source.kind === 'factory' ? null : '2026-11-10T11:59:59.000Z',
            },
          ])
        ),
      },
    };
    render(<FactoryApp client={new FactoryClient(async () => json(board))} />);
    await screen.findByText('Implement the command centre');
    const status = screen.getByText('Attention count may be outdated').closest('[role="status"]');
    if (!status) throw new Error('Expected the attention qualification status');
    expect(status.textContent).toContain('github');
    expect(status.querySelector('time')?.getAttribute('datetime')).toBe('2026-11-10T11:58:00.000Z');
  }
);
it(
  'dates attention after a source expires while successful board reads remain not-modified',
  componentTests,
  async () => {
    const now = Date.UTC(2026, 10, 10, 12);
    vi.useFakeTimers({ now });
    const seed = await sample(),
      source = Object.values(seed.entities.sources).find((s) => s.kind === 'github');
    if (!source) throw new Error('Expected GitHub source');
    const board: FactoryV2Snapshot = {
      ...seed,
      entities: {
        ...seed.entities,
        sources: {
          ...seed.entities.sources,
          [source.id]: { ...source, staleAt: new Date(now + 5000).toISOString() },
        },
      },
    };
    let reads = 0;
    const client = new FactoryClient(async () =>
      ++reads === 1 ? json(board) : new Response(null, { status: 304 })
    );
    await act(async () => {
      render(<FactoryApp client={client} />);
    });
    expect(screen.queryByText('Attention count may be outdated')).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(reads).toBeGreaterThan(1);
    const status = screen.getByRole('status');
    expect(status.textContent).toContain('Attention count may be outdated');
    expect(status.querySelector('time')?.getAttribute('datetime')).toBe(source.observedAt);
    expect(screen.queryByRole('button', { name: 'Refresh observations' })).toBeNull();
    expect(screen.queryByText(/Showing last-known board/)).toBeNull();
  }
);
it(
  'marks sources stale as time passes even when board requests return not-modified',
  componentTests,
  async () => {
    const seed = await sample(),
      source = Object.values(seed.entities.sources)[0];
    const now = Date.now(),
      board = {
        ...seed,
        entities: {
          ...seed.entities,
          sources: {
            ...seed.entities.sources,
            [source.id]: { ...source, staleAt: new Date(now + 5000).toISOString() },
          },
        },
      };
    vi.useFakeTimers({ now });
    let reads = 0;
    const client = new FactoryClient(async () =>
      ++reads === 1 ? json(board) : new Response(null, { status: 304 })
    );
    await act(async () => {
      render(<FactoryApp client={client} />);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Factory settings' }));
    fireEvent.click(screen.getByText('Source coverage: complete'));
    expect(screen.queryByText(/ · stale/)).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(screen.getByText(/ · stale/)).toBeTruthy();
  }
);
