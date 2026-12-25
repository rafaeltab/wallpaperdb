import { Monitor, Smartphone } from 'lucide-react';
import { type ReactNode, useId } from 'react';
import { Input } from '@/components/ui/input';
import { type DeviceSize, type DeviceSizeGroup, deviceSizes } from '@/features/device-sizes';
import type { CustomSizeInput, PresetAvailability } from '@/features/wallpaper-download';
import { currentDeviceSize } from '@/features/wallpaper-download/adapters/react';

/** The exact original, a preset/device box, or user-entered custom dimensions. */
export type DownloadTarget =
  | { readonly id: 'original'; readonly size?: undefined }
  | { readonly id: 'custom'; readonly size?: undefined }
  | { readonly id: string; readonly size: DeviceSize };

export const originalTarget: DownloadTarget = { id: 'original' };
export const customTarget: DownloadTarget = { id: 'custom' };

export const sizeText = ({ width, height }: DeviceSize) => `${width} × ${height}`;

const deviceIcons: Record<DeviceSizeGroup['device'], typeof Monitor> = {
  Desktop: Monitor,
  Ultrawide: Monitor,
  Phone: Smartphone,
};

interface DownloadSizesProps {
  selected: DownloadTarget;
  expanded: boolean;
  custom: CustomSizeInput;
  onSelect: (target: DownloadTarget) => void;
  onCustomChange: (custom: CustomSizeInput) => void;
  /** Undefined while its size is unknown. */
  original?: DeviceSize;
  /** Undefined while there is only the original. */
  availability?: (size: DeviceSize) => PresetAvailability;
}

const refusals = { available: undefined, enlarges: 'Too large', unsupported: 'Unavailable' };

const radioClass =
  'relative flex min-h-11 cursor-pointer flex-col justify-center rounded-md border px-2 py-1 text-xs tabular-nums ring-ring/50 has-checked:border-primary has-checked:bg-primary/10 has-focus-visible:ring-[3px] has-disabled:cursor-not-allowed has-disabled:border-dashed has-disabled:text-muted-foreground sm:min-h-9';

export function DownloadSizes({
  selected,
  expanded,
  custom,
  onSelect,
  onCustomChange,
  original,
  availability,
}: DownloadSizesProps) {
  const name = useId();
  const widthId = useId();
  const heightId = useId();
  const option = (target: DownloadTarget, children: ReactNode) => {
    const kind = target.size ? availability?.(target.size) : 'available';
    const disabled = target.id === 'custom' ? !availability : kind !== 'available';
    return (
      <label key={target.id} className={radioClass}>
        <input
          type="radio"
          name={name}
          className="absolute inset-0 size-full cursor-[inherit] opacity-0"
          checked={selected.id === target.id}
          disabled={disabled}
          onChange={() => onSelect(target)}
        />
        {children}
        {target.size && kind && refusals[kind] && (
          <span className="text-[11px]">{refusals[kind]}</span>
        )}
      </label>
    );
  };
  const device = currentDeviceSize();

  return (
    <fieldset className="space-y-4">
      <legend className="sr-only">Size</legend>
      <div className="grid grid-cols-2 gap-2">
        {option(
          originalTarget,
          <>
            <span className="text-sm font-medium">Original</span>
            <span className="text-muted-foreground">
              {original ? sizeText(original) : 'Unchanged file'}
            </span>
          </>
        )}
        {option(
          { id: 'device', size: device },
          <>
            <span className="text-sm font-medium">Current device</span>
            <span className="text-muted-foreground">{sizeText(device)}</span>
          </>
        )}
      </div>
      <div className="grid grid-cols-3 gap-2 sm:gap-3">
        {deviceSizes.map((group) => {
          const Icon = deviceIcons[group.device];
          const sizes = expanded ? [...group.sizes, ...group.more] : group.sizes;
          return (
            <div key={group.device} className="space-y-1.5">
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Icon aria-hidden className="size-3.5" />
                {group.device}
              </p>
              {sizes.map((size) =>
                option({ id: sizeText(size), size }, <span>{sizeText(size)}</span>)
              )}
            </div>
          );
        })}
      </div>
      {expanded && (
        <div className="flex flex-wrap items-end gap-2 sm:gap-3">
          {option(customTarget, <span className="px-2 text-sm font-medium">Custom</span>)}
          <div className="grid gap-1 text-xs font-medium">
            <label htmlFor={widthId}>Width</label>
            <Input
              id={widthId}
              className="h-11 w-24 tabular-nums sm:h-9 sm:w-28"
              inputMode="numeric"
              placeholder="Auto"
              disabled={!availability}
              value={custom.width}
              onChange={(event) => onCustomChange({ ...custom, width: event.target.value })}
            />
          </div>
          <span aria-hidden className="pb-2 text-muted-foreground">
            ×
          </span>
          <div className="grid gap-1 text-xs font-medium">
            <label htmlFor={heightId}>Height</label>
            <Input
              id={heightId}
              className="h-11 w-24 tabular-nums sm:h-9 sm:w-28"
              inputMode="numeric"
              placeholder="Auto"
              disabled={!availability}
              value={custom.height}
              onChange={(event) => onCustomChange({ ...custom, height: event.target.value })}
            />
          </div>
        </div>
      )}
    </fieldset>
  );
}
