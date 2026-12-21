import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute, Link, useNavigate, useParams } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  describeTarget,
  type PlanReadiness,
  type PlanView,
  reserveCommand,
} from '@/features/bulk-generation';
import { browserBulkGenerationApi } from '@/features/bulk-generation/adapters/http';
import { browserUuid } from '@/lib/browser-uuid';

export const Route = createFileRoute('/admin/plans/$planId')({
  component: PlanPage,
});

const api = browserBulkGenerationApi();
const readinessLabels: Record<PlanReadiness, string> = {
  planning: 'Planning',
  ready: 'Ready',
  stale: 'Stale: the active revision changed; create a new plan',
};

export function PlanPage() {
  const { planId = '' } = useParams({ strict: false });
  return <PlanContent key={planId} planId={planId} />;
}

function PlanContent({ planId }: { planId: string }) {
  // The cursors of the pages before the current one; the last is the current page's cursor.
  const [cursors, setCursors] = useState<readonly string[]>([]);
  const after = cursors.at(-1);
  const plan = useQuery({
    queryKey: ['bulk-generation', 'plan', planId, after ?? ''],
    queryFn: ({ signal }) => api.plan(planId, after, signal),
    refetchInterval: (query) => (query.state.data?.readiness === 'planning' ? 2000 : false),
  });

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-6">
      <Link to="/admin" className="text-sm text-muted-foreground hover:underline">
        ← Bulk generation
      </Link>
      <h1 className="text-2xl font-semibold">Plan {planId}</h1>
      {plan.isPending && <p className="text-muted-foreground">Loading…</p>}
      {plan.isError && <p className="text-destructive">{plan.error.message}</p>}
      {plan.data && (
        <>
          <PlanFacts plan={plan.data} />
          <StartRun plan={plan.data} />
          <Card>
            <CardHeader>
              <CardTitle>Targets</CardTitle>
              <CardDescription>
                Applicable Assets are new work for this revision or already unchanged. Retired
                counts outcomes of targets that are no longer configured.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <table className="w-full text-left text-sm" data-testid="plan-summaries">
                <thead>
                  <tr className="border-b">
                    <th className="py-2">Asset type</th>
                    <th>Target</th>
                    <th className="text-right">Applicable</th>
                    <th className="text-right">New</th>
                    <th className="text-right">Unchanged</th>
                    <th className="text-right">Retired</th>
                  </tr>
                </thead>
                <tbody>
                  {plan.data.targets.map((target) => (
                    <tr key={`${target.assetType}:${target.target}`} className="border-b">
                      <td className="py-1">{target.assetType}</td>
                      <td title={target.target}>
                        {describeTarget(target.target)}
                        {!target.configured && <Badge variant="outline">retired</Badge>}
                      </td>
                      <td className="text-right">{target.applicable}</td>
                      <td className="text-right">{target.new}</td>
                      <td className="text-right">{target.unchanged}</td>
                      <td className="text-right">{target.retired}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {plan.data.targets.length === 0 && (
                <p className="text-sm text-muted-foreground">No targets in this page.</p>
              )}
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  disabled={cursors.length === 0}
                  onClick={() => setCursors((current) => current.slice(0, -1))}
                >
                  Previous page
                </Button>
                <Button
                  variant="outline"
                  disabled={!plan.data.nextCursor}
                  onClick={() => {
                    const next = plan.data.nextCursor;
                    if (next) setCursors((current) => [...current, next]);
                  }}
                >
                  Next page
                </Button>
              </div>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}

function PlanFacts({ plan }: { plan: PlanView }) {
  const scope =
    'assetTypes' in plan.scope
      ? `Asset types: ${plan.scope.assetTypes.join(', ')}`
      : `${plan.scope.assetIds.length} explicit Assets`;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          Readiness
          <Badge
            variant={plan.readiness === 'stale' ? 'destructive' : 'secondary'}
            data-testid="plan-readiness"
          >
            {readinessLabels[plan.readiness]}
          </Badge>
        </CardTitle>
        <CardDescription>{scope}</CardDescription>
      </CardHeader>
      <CardContent>
        <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-muted-foreground">Revision</dt>
          <dd className="break-all font-mono" data-testid="plan-revision">
            {plan.revision}
          </dd>
          <dt className="text-muted-foreground">Population high-water mark</dt>
          <dd>{plan.highWaterMark}</dd>
          <dt className="text-muted-foreground">Assets summarized</dt>
          <dd data-testid="plan-assets">{plan.assets}</dd>
          <dt className="text-muted-foreground">Created</dt>
          <dd>{new Date(plan.createdAt).toLocaleString()}</dd>
        </dl>
      </CardContent>
    </Card>
  );
}

/** Starts the ready plan once. A repeated click replays the same start. */
function StartRun({ plan }: { plan: PlanView }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  // One key per plan page: a retried start replays instead of being refused as a new request.
  const [idempotencyKey] = useState(browserUuid);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const mutationKey = ['bulk-generation', 'start-plan', plan.planId] as const;
  const mutating = useIsMutating({ mutationKey }) > 0;
  const start = useMutation({
    mutationKey,
    mutationFn: async (command: {
      readonly planId: string;
      readonly key: string;
      readonly release: () => void;
    }) => {
      try {
        return await api.startPlan(command.planId, command.key);
      } finally {
        command.release();
      }
    },
    onSuccess: (run, command) => {
      // The plan now has its run; cached pages of it would still offer a start.
      void queryClient.invalidateQueries({ queryKey: ['bulk-generation', 'plan', command.planId] });
      if (active.current) void navigate({ to: '/admin/runs/$runId', params: { runId: run.runId } });
    },
  });
  const pending = start.isPending || mutating;
  const dispatch = () => {
    if (plan.readiness !== 'ready' || pending) return;
    const release = reserveCommand(queryClient, `plan:${plan.planId}`);
    if (!release) return;
    start.mutate({ planId: plan.planId, key: idempotencyKey, release });
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle>Run</CardTitle>
        <CardDescription>
          Starting generates the new work of this exact plan. Assets created after the plan are left
          to ordinary per-Asset generation.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        {plan.runId ? (
          <Link
            to="/admin/runs/$runId"
            params={{ runId: plan.runId }}
            className="text-sm underline"
            data-testid="plan-run-link"
          >
            View run {plan.runId}
          </Link>
        ) : (
          <Button
            data-testid="plan-start"
            disabled={plan.readiness !== 'ready' || pending}
            onClick={dispatch}
          >
            Start run
          </Button>
        )}
        {start.error && <p className="text-sm text-destructive">{start.error.message}</p>}
      </CardContent>
    </Card>
  );
}
