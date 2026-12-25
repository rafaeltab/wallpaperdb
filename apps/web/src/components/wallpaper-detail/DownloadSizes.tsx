import { Monitor, Smartphone } from 'lucide-react';
import { type ReactNode, useId } from 'react';
import { type DeviceSize, type DeviceSizeGroup, deviceSizes } from '@/features/device-sizes';
import type { SizeOutcome } from '@/features/wallpaper-download';
import { currentDeviceSize } from '@/features/wallpaper-download/adapters/react';

/** The exact original, or a box that the picture has to fit inside. */
export type DownloadTarget =
  | { readonly id: 'original'; readonly size?: undefined }
  | { readonly id: string; readonly size: DeviceSize };

export const originalTarget: DownloadTarget = { id: 'original' };

export const sizeText = ({ width, height }: DeviceSize) => `${width} × ${height}`;

const deviceIcons: Record<DeviceSizeGroup['device'], typeof Monitor> = {
  Desktop: Monitor,
  Ultrawide: Monitor,
  Phone: Smartphone,
};

interface DownloadSizesProps {
  selected: DownloadTarget;
  onSelect: (target: DownloadTarget) => void;
  /** Undefined while its size is unknown. */
  original?: DeviceSize;
  /** Undefined while there is only the original. */
  outcome?: (size: DeviceSize) => SizeOutcome;
}

const refusals = { available: undefined, enlarges: 'Too large', unsupported: 'Unavailable' };

export function DownloadSizes({ selected, onSelect, original, outcome }: DownloadSizesProps) {
  const name = useId();
  const option = (target: DownloadTarget, children: ReactNode) => {
    const kind = target.size ? outcome?.(target.size).kind : 'available';
    return (
      <label
        key={target.id}
        className="relative flex min-h-11 cursor-pointer flex-col justify-center rounded-md border px-2 py-1 text-xs tabular-nums ring-ring/50 has-checked:border-primary has-checked:bg-primary/10 has-focus-visible:ring-[3px] has-disabled:cursor-not-allowed has-disabled:border-dashed has-disabled:text-muted-foreground sm:min-h-9"
      >
        <input
          type="radio"
          name={name}
          className="absolute inset-0 size-full cursor-[inherit] opacity-0"
          checked={selected.id === target.id}
          disabled={kind !== 'available'}
          onChange={() => onSelect(target)}
        />
        {children}
        {kind && refusals[kind] && <span className="text-[11px]">{refusals[kind]}</span>}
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
          return (
            <div key={group.device} className="space-y-1.5">
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Icon aria-hidden className="size-3.5" />
                {group.device}
              </p>
              {group.sizes.map((size) =>
                option({ id: sizeText(size), size }, <span>{sizeText(size)}</span>)
              )}
            </div>
          );
        })}
      </div>
    </fieldset>
  );
}
