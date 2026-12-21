import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  configuration: vi.fn(),
  createPlan: vi.fn(),
  plan: vi.fn(),
}));
const navigate = vi.hoisted(() => vi.fn());
const params = vi.hoisted(() => ({ planId: 'plan_1' }));
vi.mock('@/features/bulk-generation/adapters/http', () => ({
  browserBulkGenerationApi: () => api,
}));
vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (config: Record<string, unknown>) => config,
  useNavigate: () => navigate,
  useParams: () => params,
  Link: ({ children }: { children: ReactNode }) => <a href="/admin">{children}</a>,
}));

import { BulkGenerationError } from '@/features/bulk-generation';
import { AdminDashboard } from '@/routes/admin.index';
import { PlanPage } from '@/routes/admin.plans.$planId';
import { componentTests } from '../helpers/tags';

const configuration = {
  revision: 'a'.repeat(64),
  assetTypes: [
    { assetType: 'picture', targets: 28 },
    { assetType: 'wallpaper', targets: 25 },
  ],
};
const reference = {
  planId: 'plan_1',
  revision: 'a'.repeat(64),
  highWaterMark: 42,
  scope: { assetTypes: ['wallpaper'] },
  createdAt: '2026-12-01T10:00:00.000Z',
};
const summary = (width: number) => ({
  assetType: 'wallpaper',
  target: `{"format":"inherit","gamut":"srgb","height":1080,"range":"sdr","width":${width}}`,
  configured: true,
  applicable: 3,
  new: 2,
  unchanged: 1,
  retired: 0,
});
const view = (overrides: Record<string, unknown> = {}) => ({
  ...reference,
  state: 'planned',
  readiness: 'ready',
  activeRevision: 'a'.repeat(64),
  assets: 3,
  targets: [summary(1920)],
  ...overrides,
});

function renderPage(page: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{page}</QueryClientProvider>);
}
afterEach(() => {
  vi.clearAllMocks();
});

describe('bulk generation dashboard', componentTests, () => {
  it('shows the active revision without any control to change it', async () => {
    api.configuration.mockResolvedValue(configuration);
    renderPage(<AdminDashboard />);
    expect(await screen.findByTestId('admin-active-revision')).toHaveTextContent(
      configuration.revision
    );
    const card = screen.getByText('Active configuration').closest('[data-slot="card"]');
    if (!(card instanceof HTMLElement)) throw new Error('Expected the configuration card');
    expect(within(card).queryAllByRole('textbox')).toEqual([]);
    expect(within(card).queryAllByRole('button')).toEqual([]);
    expect(within(card).queryAllByRole('checkbox')).toEqual([]);
  });

  it('creates a plan for the chosen Asset types and opens it', async () => {
    api.configuration.mockResolvedValue(configuration);
    api.createPlan.mockResolvedValue(reference);
    renderPage(<AdminDashboard />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'wallpaper' }));
    fireEvent.click(screen.getByTestId('admin-create-plan'));
    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith({
        to: '/admin/plans/$planId',
        params: { planId: 'plan_1' },
      })
    );
    expect(api.createPlan).toHaveBeenCalledWith({ assetTypes: ['wallpaper'] }, expect.any(String));
  });

  it('repeats an unchanged submission with its key and uses a new key after an edit', async () => {
    api.configuration.mockResolvedValue(configuration);
    api.createPlan.mockRejectedValue(new Error('offline'));
    renderPage(<AdminDashboard />);
    fireEvent.click(screen.getByRole('radio', { name: 'Asset IDs' }));
    fireEvent.change(screen.getByLabelText(/Asset IDs \(at most 500\)/), {
      target: { value: 'asset_a\nasset_b' },
    });
    fireEvent.click(screen.getByTestId('admin-create-plan'));
    await screen.findByText('offline');
    fireEvent.click(screen.getByTestId('admin-create-plan'));
    await waitFor(() => expect(api.createPlan).toHaveBeenCalledTimes(2));
    fireEvent.change(screen.getByLabelText(/Asset IDs \(at most 500\)/), {
      target: { value: 'asset_a' },
    });
    fireEvent.click(screen.getByTestId('admin-create-plan'));
    await waitFor(() => expect(api.createPlan).toHaveBeenCalledTimes(3));
    const [first, second, third] = api.createPlan.mock.calls;
    expect(first?.[0]).toEqual({ assetIds: ['asset_a', 'asset_b'] });
    expect(second?.[1]).toBe(first?.[1]);
    expect(third).toEqual([{ assetIds: ['asset_a'] }, expect.any(String)]);
    expect(third?.[1]).not.toBe(first?.[1]);
  });

  it('explains a rejected plan and an incomplete scope', async () => {
    api.configuration.mockResolvedValue(configuration);
    api.createPlan.mockRejectedValue(
      new BulkGenerationError('The active configuration changed. Reload the dashboard.')
    );
    renderPage(<AdminDashboard />);
    fireEvent.click(screen.getByTestId('admin-create-plan'));
    expect(await screen.findByText('Choose at least one Asset type.')).toBeInTheDocument();
    expect(api.createPlan).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'picture' }));
    fireEvent.click(screen.getByTestId('admin-create-plan'));
    expect(await screen.findByText(/active configuration changed/)).toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('dispatches only one plan creation on synchronous double submission', async () => {
    let resolveCreate: (value: typeof reference) => void = () => {};
    api.configuration.mockResolvedValue(configuration);
    api.createPlan.mockImplementation(
      () =>
        new Promise<typeof reference>((resolve) => {
          resolveCreate = resolve;
        })
    );
    renderPage(<AdminDashboard />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'wallpaper' }));
    const button = screen.getByTestId('admin-create-plan');
    await act(async () => {
      button.click();
      button.click();
    });
    expect(api.createPlan).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveCreate(reference);
    });
    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith({
        to: '/admin/plans/$planId',
        params: { planId: 'plan_1' },
      })
    );
  });
});

describe('bulk generation plan', componentTests, () => {
  it('shows readiness, plan facts and target summaries', async () => {
    api.plan.mockResolvedValue(view());
    renderPage(<PlanPage />);
    expect(await screen.findByTestId('plan-readiness')).toHaveTextContent('Ready');
    expect(screen.getByTestId('plan-assets')).toHaveTextContent('3');
    expect(screen.getByTestId('plan-revision')).toHaveTextContent(reference.revision);
    const rows = within(screen.getByTestId('plan-summaries')).getAllByRole('row');
    expect(rows[1]).toHaveTextContent('wallpaper1920×1080 · sdr · srgb · inherit3210');
  });

  it('shows a stale plan and a retired target', async () => {
    api.plan.mockResolvedValue(
      view({
        readiness: 'stale',
        activeRevision: 'b'.repeat(64),
        targets: [
          { ...summary(1600), configured: false, applicable: 0, new: 0, unchanged: 0, retired: 2 },
        ],
      })
    );
    renderPage(<PlanPage />);
    expect(await screen.findByTestId('plan-readiness')).toHaveTextContent(/Stale/);
    expect(screen.getByText('retired')).toBeInTheDocument();
  });

  it('pages forward with the cursor and back to the first page', async () => {
    api.plan.mockImplementation(async (_planId: string, after?: string) =>
      after === 'cursor-2'
        ? view({ targets: [summary(1280)] })
        : view({ targets: [summary(1920)], nextCursor: 'cursor-2' })
    );
    renderPage(<PlanPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Next page' }));
    expect(await screen.findByText(/1280×1080/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }));
    expect(await screen.findByText(/1920×1080/)).toBeInTheDocument();
    expect(api.plan).toHaveBeenCalledWith('plan_1', 'cursor-2', expect.anything());
  });

  it('reports an unknown plan', async () => {
    api.plan.mockRejectedValue(new BulkGenerationError('This plan does not exist.'));
    renderPage(<PlanPage />);
    expect(await screen.findByText('This plan does not exist.')).toBeInTheDocument();
  });
});
