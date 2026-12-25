import { Button } from '@/components/ui/button';

/** One optional choice from a named group. "Any" removes it. */
export function FilterChoice<Value extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: ReadonlyArray<{ readonly value: Value; readonly label: string }>;
  value?: Value;
  onChange: (value?: Value) => void;
}) {
  const choices: ReadonlyArray<{ readonly value?: Value; readonly label: string }> = [
    { label: 'Any' },
    ...options,
  ];
  return (
    <fieldset className="min-w-0">
      <legend className="mb-2 text-sm font-medium text-foreground">{label}</legend>
      <div className="flex flex-wrap gap-2">
        {choices.map((choice) => (
          <Button
            key={choice.label}
            type="button"
            variant={choice.value === value ? 'secondary' : 'outline'}
            size="sm"
            onClick={() => onChange(choice.value)}
            aria-pressed={choice.value === value}
          >
            {choice.label}
          </Button>
        ))}
      </div>
    </fieldset>
  );
}
