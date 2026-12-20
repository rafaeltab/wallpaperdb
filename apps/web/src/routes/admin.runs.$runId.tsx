import { useQuery } from '@tanstack/react-query';
import { createFileRoute, Link, useParams } from '@tanstack/react-router';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  describeTarget,
  type FileFailure,
  type RunState,
  type RunView,
} from '@/features/bulk-generation';
import { browserBulkGenerationApi } from '@/features/bulk-generation/adapters/http';

export const Route = createFileRoute('/admin/runs/$runId')({
  component: RunPage,
});

const api = browserBulkGenerationApi();
const stateLabels: Record<RunState, string> = {
  planned: 'Planned',
  running: 'Running',
  completed: 'Completed',
  'completed-with-failures': 'Completed with failures',
};
const reasonLabels: Record<string, string> = {
  'output-limit-exceeded': 'output exceeds the size limit',
  'output-mismatch': 'output did not match the plan',
  'identity-conflict': 'conflicting output identity',
  processing: 'processing failed',
};
const unfinished = (state: RunState) => state === 'planned' || state === 'running';

export function RunPage() {
  const { runId = '' } = useParams({ strict: false });
  const run = useQuery({
    queryKey: ['bulk-generation', 'run', runId],
    queryFn: ({ signal }) => api.run(runId, signal),
    refetchInterval: (query) =>
      query.state.data && !unfinished(query.state.data.state) ? false : 2000,
  });

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-6">
      <Link to="/admin" className="text-sm text-muted-foreground hover:underline">
        ← Bulk generation
      </Link>
      <h1 className="text-2xl font-semibold">Run {runId}</h1>
      {run.isPending && <p className="text-muted-foreground">Loading…</p>}
      {run.isError && <p className="text-destructive">{run.error.message}</p>}
      {run.data && (
        <>
          <Progress run={run.data} />
          <RunningFiles run={run.data} />
          <Failures run={run.data} />
        </>
      )}
    </div>
  );
}

function Progress({ run }: { run: RunView }) {
  const totals: [string, keyof RunView['progress']][] = [
    ['Population', 'assets'],
    ['Dispatched', 'dispatched'],
    ['Nothing to generate', 'skipped'],
    ['Running', 'running'],
    ['Completed', 'completed'],
    ['Failed', 'failed'],
  ];
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          State
          <Badge
            variant={run.state === 'completed-with-failures' ? 'destructive' : 'secondary'}
            data-testid="run-state"
          >
            {stateLabels[run.state]}
          </Badge>
        </CardTitle>
        <CardDescription>
          Plan{' '}
          <Link to="/admin/plans/$planId" params={{ planId: run.planId }} className="underline">
            {run.planId}
          </Link>
        </CardDescription>
      </CardHeader>
      <CardContent>
        <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-muted-foreground">Revision</dt>
          <dd className="break-all font-mono">{run.revision}</dd>
          {totals.map(([label, field]) => (
            <div key={field} className="contents">
              <dt className="text-muted-foreground">{label}</dt>
              <dd data-testid={`run-total-${field}`}>{run.progress[field]}</dd>
            </div>
          ))}
          <dt className="text-muted-foreground">Population cursor</dt>
          <dd>
            {run.cursor} of {run.highWaterMark}
          </dd>
        </dl>
      </CardContent>
    </Card>
  );
}

function RunningFiles({ run }: { run: RunView }) {
  if (run.running.length === 0) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Running files</CardTitle>
      </CardHeader>
      <CardContent>
        <ul className="text-sm" data-testid="run-running">
          {run.running.map((file) => (
            <li key={file.assetId} className="font-mono">
              {file.assetId}
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

const describeFailure = (failure: FileFailure) =>
  failure.kind === 'exhausted'
    ? 'retries exhausted'
    : failure.targets
        .map(({ target, reason }) => `${describeTarget(target)}: ${reasonLabels[reason] ?? reason}`)
        .join('; ');

function Failures({ run }: { run: RunView }) {
  if (run.failures.length === 0) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Failed files</CardTitle>
        <CardDescription>
          Failed files are not retried. To recover them, plan and start their Assets again.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="space-y-1 text-sm" data-testid="run-failures">
          {run.failures.map((file) => (
            <li key={file.assetId}>
              <span className="font-mono">{file.assetId}</span>: {describeFailure(file.failure)}
            </li>
          ))}
        </ul>
        {run.recovery === 'new-scoped-plan' && (
          <Link to="/admin" className="mt-2 inline-block text-sm underline">
            Plan the failed Assets again
          </Link>
        )}
      </CardContent>
    </Card>
  );
}
