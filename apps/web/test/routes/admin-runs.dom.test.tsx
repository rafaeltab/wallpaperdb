import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  configuration: vi.fn(),
  createPlan: vi.fn(),
  plan: vi.fn(),
  startPlan: vi.fn(),
  run: vi.fn(),
  pauseRun: vi.fn(),
  resumeRun: vi.fn(),
}));
const navigate = vi.hoisted(() => vi.fn());
const params = vi.hoisted(() => ({ planId: 'plan_1', runId: 'run_1' }));
vi.mock('@/features/bulk-generation/adapters/http', () => ({
  browserBulkGenerationApi: () => api,
}));
vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (config: Record<string, unknown>) => config,
  useNavigate: () => navigate,
  useParams: () => params,
  Link: ({
    children,
    to,
    params: linkParams,
    ...rest
  }: {
    children: ReactNode;
    to: string;
    params?: Record<string, string>;
  }) => (
    <a
      href={Object.entries(linkParams ?? {}).reduce(
        (path, [name, value]) => path.replace(`$${name}`, value),
        to
      )}
      {...rest}
    >
      {children}
    </a>
  ),
}));

import { BulkGenerationError } from '@/features/bulk-generation';
import { PlanPage } from '@/routes/admin.plans.$planId';
import { RunPage } from '@/routes/admin.runs.$runId';
import { componentTests } from '../helpers/tags';

const plan = (overrides: Record<string, unknown> = {}) => ({
  planId: 'plan_1',
  revision: 'a'.repeat(64),
  highWaterMark: 42,
  scope: { assetTypes: ['wallpaper'] },
  createdAt: '2026-12-01T10:00:00.000Z',
  state: 'planned',
  readiness: 'ready',
  activeRevision: 'a'.repeat(64),
  assets: 3,
  targets: [],
  ...overrides,
});
const run = (overrides: Record<string, unknown> = {}) => ({
  runId: 'run_1',
  planId: 'plan_1',
  revision: 'a'.repeat(64),
  highWaterMark: 42,
  scope: { assetTypes: ['wallpaper'] },
  state: 'running',
  createdAt: '2026-12-01T11:00:00.000Z',
  activeRevision: 'a'.repeat(64),
  cursor: 7,
  progress: { assets: 3, dispatched: 2, skipped: 1, running: 2, completed: 0, failed: 0 },
  running: [{ assetId: 'asset_a', dispatchedAt: '2026-12-01T11:00:01.000Z' }],
  failures: [],
  ...overrides,
});

function renderPage(page: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = render(<QueryClientProvider client={client}>{page}</QueryClientProvider>);
  return {
    ...result,
    client,
    rerenderPage: (next: ReactNode) =>
      result.rerender(<QueryClientProvider client={client}>{next}</QueryClientProvider>),
  };
}
function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (error: Error) => void = () => {};
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}
afterEach(() => {
  params.planId = 'plan_1';
  params.runId = 'run_1';
  vi.clearAllMocks();
});

describe('starting a bulk generation plan', componentTests, () => {
  it('starts a ready plan once per page and opens its run', async () => {
    api.plan.mockResolvedValue(plan());
    api.startPlan.mockRejectedValueOnce(new Error('offline'));
    api.startPlan.mockResolvedValue(run());
    renderPage(<PlanPage />);
    fireEvent.click(await screen.findByTestId('plan-start'));
    await screen.findByText('offline');
    fireEvent.click(screen.getByTestId('plan-start'));
    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith({
        to: '/admin/runs/$runId',
        params: { runId: 'run_1' },
      })
    );
    const [first, second] = api.startPlan.mock.calls;
    expect(first?.[0]).toBe('plan_1');
    expect(second).toEqual(first);
  });

  it('refreshes the plan after a start, so it links its run', async () => {
    api.plan.mockResolvedValueOnce(plan()).mockResolvedValue(plan({ runId: 'run_1' }));
    api.startPlan.mockResolvedValue(run());
    renderPage(<PlanPage />);
    fireEvent.click(await screen.findByTestId('plan-start'));
    expect(await screen.findByTestId('plan-run-link')).toHaveAttribute('href', '/admin/runs/run_1');
  });

  it('offers no start while the plan is planning or stale', async () => {
    api.plan.mockResolvedValue(plan({ readiness: 'stale', activeRevision: 'b'.repeat(64) }));
    renderPage(<PlanPage />);
    expect(await screen.findByTestId('plan-start')).toBeDisabled();
  });

  it('links a started plan to its run instead of starting it again', async () => {
    api.plan.mockResolvedValue(plan({ runId: 'run_1' }));
    renderPage(<PlanPage />);
    expect(await screen.findByTestId('plan-run-link')).toHaveAttribute('href', '/admin/runs/run_1');
    expect(screen.queryByTestId('plan-start')).not.toBeInTheDocument();
  });

  it('explains an overlapping run', async () => {
    api.plan.mockResolvedValue(plan());
    api.startPlan.mockRejectedValue(
      new BulkGenerationError('An unfinished run already covers some of these Assets.')
    );
    renderPage(<PlanPage />);
    fireEvent.click(await screen.findByTestId('plan-start'));
    expect(await screen.findByText(/already covers/)).toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('dispatches only one start on synchronous double invocation', async () => {
    const first = deferred<ReturnType<typeof run>>();
    api.plan.mockResolvedValue(plan());
    api.startPlan.mockReturnValueOnce(first.promise).mockResolvedValue(run());
    renderPage(<PlanPage />);
    const button = await screen.findByTestId('plan-start');
    await act(async () => {
      button.click();
      button.click();
    });
    expect(api.startPlan).toHaveBeenCalledTimes(1);
    await act(async () => {
      first.reject(new Error('offline'));
    });
    expect(await screen.findByText('offline')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('plan-start'));
    await waitFor(() => expect(api.startPlan).toHaveBeenCalledTimes(2));
  });
});

describe('bulk generation run', componentTests, () => {
  it('shows state, progress totals and running files', async () => {
    api.run.mockResolvedValue(run());
    renderPage(<RunPage />);
    expect(await screen.findByTestId('run-state')).toHaveTextContent('Running');
    expect(screen.getByTestId('run-total-assets')).toHaveTextContent('3');
    expect(screen.getByTestId('run-total-skipped')).toHaveTextContent('1');
    expect(screen.getByTestId('run-running')).toHaveTextContent('asset_a');
    expect(screen.queryByTestId('run-failures')).not.toBeInTheDocument();
  });

  it('shows failed files with their reasons and the recovery path', async () => {
    api.run.mockResolvedValue(
      run({
        state: 'completed-with-failures',
        running: [],
        progress: { assets: 3, dispatched: 2, skipped: 1, running: 0, completed: 1, failed: 1 },
        failures: [
          {
            assetId: 'asset_b',
            failedAt: '2026-12-01T11:04:00.000Z',
            failure: {
              kind: 'targets',
              targets: [
                {
                  target:
                    '{"format":"inherit","gamut":"srgb","height":1080,"range":"sdr","width":1920}',
                  reason: 'output-limit-exceeded',
                },
              ],
            },
          },
          {
            assetId: 'asset_c',
            failedAt: '2026-12-01T11:04:30.000Z',
            failure: { kind: 'exhausted' },
          },
        ],
        recovery: 'new-scoped-plan',
      })
    );
    renderPage(<RunPage />);
    expect(await screen.findByTestId('run-state')).toHaveTextContent('Completed with failures');
    const failures = within(screen.getByTestId('run-failures')).getAllByRole('listitem');
    expect(failures[0]).toHaveTextContent(
      'asset_b: 1920×1080 · sdr · srgb · inherit: output exceeds the size limit'
    );
    expect(failures[1]).toHaveTextContent('asset_c: retries exhausted');
    expect(screen.getByRole('link', { name: 'Plan the failed Assets again' })).toHaveAttribute(
      'href',
      '/admin'
    );
  });

  it('pauses a running run, replaying a retried pause, and shows it pausing', async () => {
    api.run.mockResolvedValueOnce(run()).mockResolvedValue(run({ state: 'pausing' }));
    api.pauseRun.mockRejectedValueOnce(new Error('offline'));
    api.pauseRun.mockResolvedValue(run({ state: 'pausing' }));
    renderPage(<RunPage />);
    fireEvent.click(await screen.findByTestId('run-pause'));
    await screen.findByText('offline');
    fireEvent.click(screen.getByTestId('run-pause'));
    await waitFor(() => expect(screen.getByTestId('run-state')).toHaveTextContent('Pausing'));
    const [first, second] = api.pauseRun.mock.calls;
    expect(first?.[0]).toBe('run_1');
    expect(second).toEqual(first);
    expect(screen.getByTestId('run-resume')).toBeInTheDocument();
  });

  it('resumes a paused run with a new key after an earlier resume succeeded', async () => {
    api.run.mockResolvedValue(run({ state: 'paused', running: [] }));
    api.resumeRun.mockResolvedValue(run());
    renderPage(<RunPage />);
    expect(await screen.findByTestId('run-state')).toHaveTextContent('Paused');
    expect(screen.queryByTestId('run-pause')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('run-resume'));
    await waitFor(() => expect(api.resumeRun).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('run-resume')).toBeEnabled());
    fireEvent.click(screen.getByTestId('run-resume'));
    await waitFor(() => expect(api.resumeRun).toHaveBeenCalledTimes(2));
    const [first, second] = api.resumeRun.mock.calls;
    expect(second?.[1]).not.toBe(first?.[1]);
  });

  it('explains a run that needs a replan and offers no control', async () => {
    api.run.mockResolvedValue(run({ state: 'needs-replan' }));
    renderPage(<RunPage />);
    expect(await screen.findByTestId('run-state')).toHaveTextContent('Needs replan');
    expect(screen.getByTestId('run-replan')).toHaveTextContent(/never resumes/);
    expect(screen.getByRole('link', { name: 'Plan these Assets again' })).toHaveAttribute(
      'href',
      '/admin'
    );
    expect(screen.queryByTestId('run-pause')).not.toBeInTheDocument();
    expect(screen.queryByTestId('run-resume')).not.toBeInTheDocument();
  });

  it('offers no control for a finished run', async () => {
    api.run.mockResolvedValue(run({ state: 'completed', running: [] }));
    renderPage(<RunPage />);
    expect(await screen.findByTestId('run-state')).toHaveTextContent('Completed');
    expect(screen.queryByTestId('run-pause')).not.toBeInTheDocument();
    expect(screen.queryByTestId('run-resume')).not.toBeInTheDocument();
  });

  it('reports an unknown run', async () => {
    api.run.mockRejectedValue(new BulkGenerationError('This run does not exist.'));
    renderPage(<RunPage />);
    expect(await screen.findByText('This run does not exist.')).toBeInTheDocument();
  });

  it('dispatches only one control command on synchronous double invocation', async () => {
    const first = deferred<ReturnType<typeof run>>();
    api.run.mockResolvedValue(run());
    api.pauseRun.mockReturnValueOnce(first.promise).mockResolvedValue(run({ state: 'pausing' }));
    renderPage(<RunPage />);
    const button = await screen.findByTestId('run-pause');
    await act(async () => {
      button.click();
      button.click();
    });
    expect(api.pauseRun).toHaveBeenCalledTimes(1);
    await act(async () => {
      first.reject(new Error('offline'));
    });
    expect(await screen.findByText('offline')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('run-pause'));
    await waitFor(() => expect(api.pauseRun).toHaveBeenCalledTimes(2));
  });

  it('isolates keys, errors and cache invalidation when navigating mid-flight between runs', async () => {
    const firstPause = deferred<ReturnType<typeof run>>();
    const secondReject = deferred<ReturnType<typeof run>>();
    api.run.mockImplementation(async (id: string) => run({ runId: id, state: 'running' }));
    api.pauseRun
      .mockReturnValueOnce(firstPause.promise)
      .mockRejectedValueOnce(new Error('run 2 offline'))
      .mockResolvedValueOnce(run({ runId: 'run_2', state: 'pausing' }))
      .mockReturnValueOnce(secondReject.promise);

    const view = renderPage(<RunPage />);
    // Pre-populate replacement runs in cache so navigating switches run.data without unmounting an unkeyed child.
    view.client.setQueryData(['bulk-generation', 'run', 'run_2'], run({ runId: 'run_2' }));
    view.client.setQueryData(['bulk-generation', 'run', 'run_3'], run({ runId: 'run_3' }));
    fireEvent.click(await screen.findByTestId('run-pause'));
    await waitFor(() => expect(api.pauseRun).toHaveBeenCalledWith('run_1', expect.any(String)));

    params.runId = 'run_2';
    view.rerenderPage(<RunPage />);
    expect(await screen.findByRole('heading', { name: 'Run run_2' })).toBeInTheDocument();
    expect(screen.getByTestId('run-pause')).toBeEnabled();
    const run2FetchesBefore = api.run.mock.calls.filter(([id]) => id === 'run_2').length;

    await act(async () => {
      firstPause.resolve(run({ runId: 'run_1', state: 'pausing' }));
    });
    expect(api.run.mock.calls.filter(([id]) => id === 'run_2').length).toBe(run2FetchesBefore);

    // run_2 keeps its own pause key across a failed retry, untouched by run_1's completion.
    fireEvent.click(screen.getByTestId('run-pause'));
    await screen.findByText('run 2 offline');
    fireEvent.click(screen.getByTestId('run-pause'));
    await waitFor(() => expect(api.pauseRun).toHaveBeenCalledTimes(3));
    expect(api.pauseRun.mock.calls[1]?.[0]).toBe('run_2');
    expect(api.pauseRun.mock.calls[2]).toEqual(api.pauseRun.mock.calls[1]);
    expect(api.pauseRun.mock.calls[1]?.[1]).not.toBe(api.pauseRun.mock.calls[0]?.[1]);

    // An in-flight failure from run_2 must not appear after navigating to run_3.
    await waitFor(() => expect(screen.getByTestId('run-pause')).toBeEnabled());
    fireEvent.click(screen.getByTestId('run-pause'));
    await waitFor(() => expect(api.pauseRun).toHaveBeenCalledTimes(4));
    params.runId = 'run_3';
    view.rerenderPage(<RunPage />);
    expect(await screen.findByRole('heading', { name: 'Run run_3' })).toBeInTheDocument();
    await act(async () => {
      secondReject.reject(new Error('stale run 2 error'));
    });
    expect(screen.queryByText('stale run 2 error')).not.toBeInTheDocument();
  });

  it('keeps an in-flight run control blocked after navigating away and back to the same run', async () => {
    const firstPause = deferred<ReturnType<typeof run>>();
    api.run.mockImplementation(async (id: string) => run({ runId: id, state: 'running' }));
    api.pauseRun.mockReturnValueOnce(firstPause.promise);

    const view = renderPage(<RunPage />);
    view.client.setQueryData(['bulk-generation', 'run', 'run_2'], run({ runId: 'run_2' }));
    fireEvent.click(await screen.findByTestId('run-pause'));
    await waitFor(() => expect(api.pauseRun).toHaveBeenCalledTimes(1));

    params.runId = 'run_2';
    view.rerenderPage(<RunPage />);
    expect(screen.getByTestId('run-pause')).toBeEnabled();

    params.runId = 'run_1';
    view.rerenderPage(<RunPage />);
    expect(screen.getByTestId('run-pause')).toBeDisabled();
    fireEvent.click(screen.getByTestId('run-pause'));
    expect(api.pauseRun).toHaveBeenCalledTimes(1);

    await act(async () => {
      firstPause.resolve(run({ runId: 'run_1', state: 'pausing' }));
    });
    await waitFor(() => expect(screen.getByTestId('run-pause')).toBeEnabled());
  });
});
