import { useEffect, useEffectEvent, useRef, useState } from 'react';
import {
  initialPictureCrop,
  movePictureCrop,
  zoomPictureCrop,
  wheelPictureCrop,
  pinchPictureCrop,
  pictureCropNeedsEnlargement,
  type PictureCrop,
  type PictureDimensions,
} from '#src/features/picture-editor/index.js';
import { RotateCcw, TriangleAlert } from 'lucide-react';
import { Button } from '#src/components/ui/button.js';
import { cn } from '#src/lib/utils.js';

export function ProfilePictureCrop({
  source,
  crop,
  output,
  previewUrl,
  disabled,
  onChange,
}: {
  source: PictureDimensions;
  crop: PictureCrop;
  output: PictureDimensions | undefined;
  previewUrl: string;
  disabled: boolean;
  onChange: (crop: PictureCrop) => void;
}) {
  const enlarged = Boolean(output && pictureCropNeedsEnlargement(crop, output));
  const qualityFeedback = [
    enlarged ? 'This crop will be enlarged and may look pixelated.' : '',
    crop.maxZoom === 1
      ? 'The shorter side of this picture is 64 pixels or smaller. Further zoom is disabled, but you can still apply it.'
      : '',
  ]
    .filter(Boolean)
    .join(' ');
  const [announcement, setAnnouncement] = useState('');
  useEffect(() => {
    setAnnouncement(enlarged ? 'Picture quality warning. This crop may look pixelated.' : '');
  }, [enlarged]);
  const apertureFraction = 0.75;
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ crop: PictureCrop; distance: number } | null>(null);
  function distance() {
    const [first, second] = pointers.current.values();
    return first && second ? Math.hypot(second.x - first.x, second.y - first.y) : 0;
  }
  function release(pointerId: number) {
    pointers.current.delete(pointerId);
    pinch.current = null;
  }
  const viewport = useRef<HTMLFieldSetElement>(null);
  const wheel = useEffectEvent((event: WheelEvent) => {
    if (disabled) return;
    const unit =
      event.deltaMode === 1
        ? 16
        : event.deltaMode === 2
          ? (viewport.current?.clientHeight ?? 0)
          : 1;
    const next = wheelPictureCrop(crop, source, event.deltaY * unit);
    if (next.zoom === crop.zoom) return;
    event.preventDefault();
    onChange(next);
  });
  useEffect(() => {
    const element = viewport.current;
    element?.addEventListener('wheel', wheel, { passive: false });
    return () => element?.removeEventListener('wheel', wheel);
  }, []);
  return (
    <div className="space-y-3">
      <fieldset
        ref={viewport}
        aria-label="Picture crop"
        aria-describedby="picture-crop-help"
        aria-disabled={disabled}
        tabIndex={disabled ? -1 : 0}
        className="relative mx-auto aspect-square w-full max-w-[55dvh] touch-none select-none overflow-hidden rounded-xl border bg-muted cursor-grab outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onKeyDown={(event) => {
          if (disabled || event.altKey || event.ctrlKey || event.metaKey) return;
          const directions: Record<string, { x: number; y: number }> = {
            ArrowLeft: { x: -1, y: 0 },
            ArrowRight: { x: 1, y: 0 },
            ArrowUp: { x: 0, y: -1 },
            ArrowDown: { x: 0, y: 1 },
          };
          const direction = Object.hasOwn(directions, event.key)
            ? directions[event.key]
            : undefined;
          if (!direction) return;
          event.preventDefault();
          onChange(
            movePictureCrop(
              crop,
              source,
              (direction.x * crop.size) / 10,
              (direction.y * crop.size) / 10
            )
          );
        }}
        onPointerDown={(event) => {
          if (disabled || event.button !== 0) return;
          event.preventDefault();
          event.currentTarget.focus({ preventScroll: true });
          event.currentTarget.setPointerCapture(event.pointerId);
          pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
          if (pointers.current.size === 2) pinch.current = { crop, distance: distance() };
        }}
        onPointerMove={(event) => {
          const previous = pointers.current.get(event.pointerId);
          if (disabled || !previous) return;
          pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
          if (pointers.current.size > 1) {
            const start = pinch.current;
            if (start) onChange(pinchPictureCrop(start.crop, source, start.distance, distance()));
            return;
          }
          const width = event.currentTarget.getBoundingClientRect().width * apertureFraction;
          if (!width) return;
          onChange(
            movePictureCrop(
              crop,
              source,
              ((event.clientX - previous.x) * crop.size) / width,
              ((event.clientY - previous.y) * crop.size) / width
            )
          );
        }}
        onPointerUp={(event) => release(event.pointerId)}
        onPointerCancel={(event) => release(event.pointerId)}
        onLostPointerCapture={(event) => release(event.pointerId)}
      >
        <img
          src={previewUrl}
          alt="Selected avatar"
          draggable={false}
          className="pointer-events-none absolute max-w-none select-none"
          style={{
            width: `${(source.width / crop.size) * apertureFraction * 100}%`,
            height: `${(source.height / crop.size) * apertureFraction * 100}%`,
            left: `${((1 - apertureFraction) / 2 - (crop.x / crop.size) * apertureFraction) * 100}%`,
            top: `${((1 - apertureFraction) / 2 - (crop.y / crop.size) * apertureFraction) * 100}%`,
          }}
        />
        <div
          aria-hidden="true"
          data-testid="picture-crop-boundary"
          className="pointer-events-none absolute rounded-full border-2 border-white shadow-[0_0_0_999px_rgb(0_0_0_/0.55)]"
          style={{ inset: `${(1 - apertureFraction) * 50}%` }}
        />
        <output aria-live="polite" className="sr-only">
          {announcement}
        </output>
      </fieldset>
      <p id="picture-crop-help" className="sr-only">
        Drag the picture or use the arrow keys to move it. Use the Zoom slider, mouse wheel, or
        pinch to resize it.
      </p>
      <div className="flex items-center gap-3">
        <label htmlFor="picture-zoom" className="text-sm">
          Zoom
        </label>
        <input
          id="picture-zoom"
          type="range"
          className="min-w-0 flex-1"
          min={1}
          max={crop.maxZoom}
          step={0.01}
          value={crop.zoom}
          disabled={disabled || crop.maxZoom === 1}
          aria-describedby={qualityFeedback ? 'picture-quality' : undefined}
          onChange={(event) => onChange(zoomPictureCrop(crop, source, Number(event.target.value)))}
        />
        <Button
          type="button"
          variant="ghost"
          size="icon"
          disabled={disabled}
          onClick={() => onChange(initialPictureCrop(source))}
          aria-label="Reset crop"
        >
          <RotateCcw className="size-4" />
        </Button>
      </div>
      {qualityFeedback && (
        <p
          id="picture-quality"
          className={cn(
            'flex items-start gap-2 text-sm',
            enlarged ? 'text-amber-800 dark:text-amber-300' : 'text-muted-foreground'
          )}
        >
          {enlarged && <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />}
          <span>{qualityFeedback}</span>
        </p>
      )}
    </div>
  );
}
