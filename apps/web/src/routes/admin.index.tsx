import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  assetIdScope,
  maxAssetIds,
  type PlanScope,
  reserveCommand,
} from '@/features/bulk-generation';
import { browserBulkGenerationApi } from '@/features/bulk-generation/adapters/http';
import { browserUuid } from '@/lib/browser-uuid';

export const Route = createFileRoute('/admin/')({
  component: AdminDashboard,
});

const api = browserBulkGenerationApi();
const bulkGenerationConfigurationKey = ['bulk-generation', 'configuration'] as const;

function ActiveRevision() {
  const configuration = useQuery({
    queryKey: bulkGenerationConfigurationKey,
    queryFn: ({ signal }) => api.configuration(signal),
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle>Active configuration</CardTitle>
        <CardDescription>
          Read-only. Configuration changes are activated by a controlled restart.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-2 text-sm">
        {configuration.isPending && <p className="text-muted-foreground">Loading…</p>}
        {configuration.isError && (
          <p className="text-destructive">The active configuration could not be read.</p>
        )}
        {configuration.data && (
          <>
            <p>
              Materialization revision{' '}
              <code className="break-all font-mono" data-testid="admin-active-revision">
                {configuration.data.revision}
              </code>
            </p>
            <ul className="text-muted-foreground">
              {configuration.data.assetTypes.map((type) => (
                <li key={type.assetType}>
                  {type.assetType}: {type.targets} configured targets
                </li>
              ))}
            </ul>
          </>
        )}
      </CardContent>
    </Card>
  );
}

export function AdminDashboard() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const configuration = useQuery({
    queryKey: bulkGenerationConfigurationKey,
    queryFn: ({ signal }) => api.configuration(signal),
  });
  const [mode, setMode] = useState<'types' | 'ids'>('types');
  const [types, setTypes] = useState<readonly string[]>([]);
  const [ids, setIds] = useState('');
  const [invalid, setInvalid] = useState<string>();
  // One key per draft: resubmitting an unchanged draft replays its plan instead of adding one.
  const [idempotencyKey, setIdempotencyKey] = useState(browserUuid);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const edit = (change: () => void) => {
    change();
    setInvalid(undefined);
    setIdempotencyKey(browserUuid());
  };
  const mutationKey = ['bulk-generation', 'create-plan'] as const;
  const mutating = useIsMutating({ mutationKey }) > 0;
  const create = useMutation({
    mutationKey,
    mutationFn: async (request: {
      readonly scope: PlanScope;
      readonly key: string;
      readonly release: () => void;
    }) => {
      try {
        return await api.createPlan(request.scope, request.key);
      } finally {
        request.release();
      }
    },
    onSuccess: (plan) => {
      if (active.current)
        void navigate({ to: '/admin/plans/$planId', params: { planId: plan.planId } });
    },
  });
  const pending = create.isPending || mutating;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (pending) return;
    let scope: PlanScope;
    if (mode === 'types') {
      if (types.length === 0) return setInvalid('Choose at least one Asset type.');
      scope = { assetTypes: types };
    } else {
      const parsed = assetIdScope(ids);
      if ('error' in parsed) return setInvalid(parsed.error);
      scope = parsed.scope;
    }
    const release = reserveCommand(queryClient, 'create-plan');
    if (!release) return;
    create.mutate({ scope, key: idempotencyKey, release });
  };
  const error = invalid ?? create.error?.message;

  return (
    <div className="mx-auto max-w-4xl space-y-6 p-6">
      <h1 className="text-2xl font-semibold">Bulk generation</h1>
      <ActiveRevision />
      <Card>
        <CardHeader>
          <CardTitle>Plan bulk generation</CardTitle>
          <CardDescription>
            A plan summarizes the Assets that exist now. Planning starts no generation.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form className="space-y-4" onSubmit={submit}>
            <fieldset className="flex gap-4">
              <legend className="sr-only">Scope</legend>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="scope"
                  checked={mode === 'types'}
                  onChange={() => edit(() => setMode('types'))}
                />
                Asset types
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="scope"
                  checked={mode === 'ids'}
                  onChange={() => edit(() => setMode('ids'))}
                />
                Asset IDs
              </label>
            </fieldset>
            {mode === 'types' ? (
              <fieldset className="space-y-2">
                <legend className="text-sm font-medium">Asset types</legend>
                {configuration.data?.assetTypes.map(({ assetType }) => (
                  <label key={assetType} className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={types.includes(assetType)}
                      onChange={(event) => {
                        const checked = event.currentTarget.checked;
                        edit(() =>
                          setTypes((current) =>
                            checked
                              ? [...current, assetType]
                              : current.filter((type) => type !== assetType)
                          )
                        );
                      }}
                    />
                    {assetType}
                  </label>
                ))}
              </fieldset>
            ) : (
              <div className="space-y-2">
                <Label htmlFor="asset-ids">Asset IDs (at most {maxAssetIds})</Label>
                <Textarea
                  id="asset-ids"
                  value={ids}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    edit(() => setIds(value));
                  }}
                  placeholder="One Asset ID per line"
                />
              </div>
            )}
            {error && (
              <Alert variant="destructive">
                <AlertTitle>Plan not created</AlertTitle>
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            <Button type="submit" disabled={pending} data-testid="admin-create-plan">
              {pending ? 'Planning…' : 'Create plan'}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
