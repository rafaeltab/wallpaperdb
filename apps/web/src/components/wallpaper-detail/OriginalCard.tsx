import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import type { DeliveryProblem } from '@/features/wallpaper-delivery';
import { useOriginalFacts } from '@/features/wallpaper-delivery/adapters/react';
import { describeOriginal, onlyNativeSize } from '@/features/wallpaper-details';
import type { IdentifiedWallpaperAsset } from '@/lib/graphql/types';
import { formatAspectRatio } from '@/lib/utils/wallpaper';

const explanations: Record<DeliveryProblem['kind'], string> = {
  pending: 'The original is still being checked. More details follow soon.',
  unavailable: 'More details are temporarily unavailable.',
  uninspectable: "The original can't be read, so nothing more is known about it.",
  failed: 'Checking the original failed, so nothing more is known about it.',
  unsupported: "More details can't be shown.",
  missing: 'The original is no longer available.',
};

interface FactsProblemProps {
  kind: DeliveryProblem['kind'];
  retrying: boolean;
  retry: () => void;
}

function FactsProblem({ kind, retrying, retry }: FactsProblemProps) {
  return (
    <div role="status" className="flex items-center justify-between gap-3">
      <p className="text-muted-foreground">{explanations[kind]}</p>
      {(kind === 'pending' || kind === 'unavailable') && (
        <Button
          variant="outline"
          size="sm"
          aria-label="Try details again"
          disabled={retrying}
          onClick={retry}
        >
          Try again
        </Button>
      )}
    </div>
  );
}

export function OriginalCard({ asset }: { asset: IdentifiedWallpaperAsset }) {
  const { outcome, retrying, retry } = useOriginalFacts(asset.id);
  const facts = outcome?.facts;
  const problem = outcome?.problem?.kind;
  const size = facts ?? onlyNativeSize(asset.capabilities);
  const rows = [
    { label: 'Size', value: size ? `${size.width}×${size.height}` : 'Unknown' },
    {
      label: 'Aspect ratio',
      value: size ? formatAspectRatio(size.width / size.height) : 'Unknown',
    },
    ...(facts ? describeOriginal(facts) : []),
  ];

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Original</CardTitle>
      </CardHeader>
      <CardContent className="space-y-2.5 pt-0 text-sm">
        <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5">
          {rows.map(({ label, value }) => (
            <div key={label}>
              <dt className="text-muted-foreground">{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        {facts?.readiness === 'original-only' && (
          <p className="text-muted-foreground">
            Some details are unknown, so this original can't be converted.
          </p>
        )}
        {problem && <FactsProblem kind={problem} retrying={retrying} retry={retry} />}
      </CardContent>
    </Card>
  );
}
