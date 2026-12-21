import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute, Link, useParams } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  describeTarget,
  type FileFailure,
  reserveCommand,
  type RunState,
  type RunView,
} from '@/features/bulk-generation';
import { browserBulkGenerationApi } from '@/features/bulk-generation/adapters/http';
import { browserUuid } from '@/lib/browser-uuid';

export const Route = createFileRoute('/admin/runs/$runId')({
  component: RunPage,
});

const api = browserBulkGenerationApi();
const stateLabels: Record<RunState, string> = {
  planned: 'Planned',
  running: 'Running',
  pausing: 'Pausing',
  paused: 'Paused',
  'needs-replan': 'Needs replan',
  completed: 'Completed',
  'completed-with-failures': 'Completed with failures',
};
const reasonLabels: Record<string, string> = {
  'output-limit-exceeded': 'output exceeds the size limit',
  'output-mismatch': 'output did not match the plan',
  'identity-conflict': 'conflicting output identity',
  processing: 'processing failed',
};
/** Whether the run may still change without an operator. */
const changing = (run: RunView) =>
  run.state === 'planned' ||
  run.state === 'running' ||
  run.state === 'pausing' ||
  (run.state === 'needs-replan' && run.progress.running > 0);

export function RunPage() {
  const { runId = '' } = useParams({ strict: false });
  const run = useQuery({
    queryKey: ['bulk-generation', 'run', runId],
    queryFn: ({ signal }) => api.run(runId, signal),
    refetchInterval: (query) => (query.state.data && !changing(query.state.data) ? false : 2000),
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
          <Controls key={run.data.runId} run={run.data} />
          <Replan run={run.data} />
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

type ControlCommand = {
  readonly runId: string;
  readonly operation: 'pause' | 'resume';
  readonly key: string;
  readonly release: () => void;
};

/** Pauses or resumes the run. Each control keeps its key until it succeeds, so a retried
 * request replays instead of being refused as a new one. */
function Controls({ run }: { run: RunView }) {
  const queryClient = useQueryClient();
  const [keys, setKeys] = useState(() => ({ pause: browserUuid(), resume: browserUuid() }));
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const operation =
    run.state === 'planned' || run.state === 'running'
      ? ('pause' as const)
      : run.state === 'pausing' || run.state === 'paused'
        ? ('resume' as const)
        : undefined;
  const mutationKey = ['bulk-generation', 'control-run', run.runId] as const;
  const mutating = useIsMutating({ mutationKey }) > 0;
  const control = useMutation({
    mutationKey,
    mutationFn: async (command: ControlCommand) => {
      try {
        return command.operation === 'pause'
          ? await api.pauseRun(command.runId, command.key)
          : await api.resumeRun(command.runId, command.key);
      } finally {
        command.release();
      }
    },
    onSuccess: (_run, command) => {
      if (active.current)
        setKeys((current) => ({ ...current, [command.operation]: browserUuid() }));
      void queryClient.invalidateQueries({ queryKey: ['bulk-generation', 'run', command.runId] });
    },
  });
  if (!operation) return null;
  const pending = control.isPending || mutating;
  const dispatch = (next: 'pause' | 'resume') => {
    if (pending) return;
    const release = reserveCommand(queryClient, `run:${run.runId}`);
    if (!release) return;
    control.mutate({ runId: run.runId, operation: next, key: keys[next], release });
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle>Control</CardTitle>
        <CardDescription>
          {operation === 'pause'
            ? 'Pausing starts no new file. The run is paused once its running files finish.'
            : 'Resuming continues from where the run stopped, without generating a file again.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        <Button
          data-testid={`run-${operation}`}
          disabled={pending}
          onClick={() => dispatch(operation)}
        >
          {operation === 'pause' ? 'Pause run' : 'Resume run'}
        </Button>
        {control.error && <p className="text-sm text-destructive">{control.error.message}</p>}
      </CardContent>
    </Card>
  );
}

function Replan({ run }: { run: RunView }) {
  if (run.state !== 'needs-replan') return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Needs a new plan</CardTitle>
        <CardDescription data-testid="run-replan">
          The active configuration changed after this run was planned, so it starts no new file and
          never resumes, even if the configuration changes back. Files it was generating still
          finish.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Link to="/admin" className="text-sm underline">
          Plan these Assets again
        </Link>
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
