import { ChevronDown, Monitor, Smartphone } from 'lucide-react';
import { useId, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { SIZE_AND_SHAPE_OPTIONS, sizeAndShapeLabel } from '@/features/browse';

type Choose = (value?: string) => void;
const unrestricted = 'Any size and shape';

/** Exactly one choice is active: a preset, a ratio, or no restriction. */
export function SizeAndShapeFilter({ value, onChange }: { value?: string; onChange: Choose }) {
  const [open, setOpen] = useState(false);
  const title = useId();
  const selection = sizeAndShapeLabel(value) ?? unrestricted;
  const choose: Choose = (next) => {
    onChange(next);
    setOpen(false);
  };
  return (
    <div className="flex flex-col items-start gap-2">
      <span id={title} className="text-sm font-medium">
        Size and shape
      </span>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={`Size and shape: ${selection}`}
          >
            {selection}
            <ChevronDown />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          aria-labelledby={title}
          collisionPadding={16}
          className="flex w-[min(28rem,calc(100vw-2rem))] flex-col gap-4"
        >
          <Choice label={unrestricted} selected={value === undefined} onChoose={() => choose()} />
          <Choices
            title="At least this size, in the same shape"
            kind="presets"
            value={value}
            onChoose={choose}
          />
          <Choices title="Only the shape, any size" kind="ratios" value={value} onChoose={choose} />
        </PopoverContent>
      </Popover>
    </div>
  );
}

function Choices({
  title,
  kind,
  value,
  onChoose,
}: {
  title: string;
  kind: 'presets' | 'ratios';
  value?: string;
  onChoose: Choose;
}) {
  return (
    <fieldset className="min-w-0">
      <legend className="mb-2 text-sm font-medium">{title}</legend>
      <div className="grid grid-cols-3 gap-2 sm:gap-3">
        {SIZE_AND_SHAPE_OPTIONS.map((group) => {
          const Icon = group.device === 'Phone' ? Smartphone : Monitor;
          return (
            <fieldset key={group.device} className="flex min-w-0 flex-col gap-1.5">
              <legend className="mb-1.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                <Icon aria-hidden="true" className="size-3.5" />
                {group.device}
              </legend>
              {group[kind].map((option) => (
                <Choice
                  key={option.value}
                  label={option.label}
                  selected={option.value === value}
                  onChoose={() => onChoose(option.value)}
                />
              ))}
            </fieldset>
          );
        })}
      </div>
    </fieldset>
  );
}

function Choice({
  label,
  selected,
  onChoose,
}: {
  label: string;
  selected: boolean;
  onChoose: () => void;
}) {
  return (
    <Button
      type="button"
      size="sm"
      variant={selected ? 'secondary' : 'outline'}
      className="w-full px-1 text-xs tabular-nums"
      aria-pressed={selected}
      onClick={onChoose}
    >
      {label}
    </Button>
  );
}
