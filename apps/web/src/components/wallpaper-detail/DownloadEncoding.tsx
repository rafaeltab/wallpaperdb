import {
  colorName,
  type DownloadOptions,
  type EncodingRequest,
  formatName,
  type Original,
} from '@/features/wallpaper-download';
import type { DownloadTarget } from './DownloadSizes';

export interface DownloadSelection extends EncodingRequest {
  readonly target: DownloadTarget;
}

interface EncodingFieldProps {
  label: string;
  value?: string;
  choices: DownloadOptions['colors'];
  /** Follows the name of a choice that isn't available. */
  unavailable: string;
  onChange: (value: string) => void;
}

function EncodingField({ label, value, choices, unavailable, onChange }: EncodingFieldProps) {
  return (
    <label className="grid min-w-0 flex-1 basis-40 gap-1.5 text-xs font-medium">
      {label}
      <select
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="h-11 w-full min-w-0 truncate rounded-md border border-input bg-background px-2 text-sm font-normal outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-60 sm:h-9"
      >
        {choices.map((choice) => (
          <option key={choice.value} value={choice.value} disabled={!choice.available}>
            {choice.available ? choice.label : `${choice.label}: ${unavailable}`}
          </option>
        ))}
      </select>
    </label>
  );
}

const only = (label: string) => [{ value: 'original', label, available: true }];

interface DownloadEncodingProps {
  facts: Original;
  options: DownloadOptions;
  selection: DownloadSelection;
  onSelect: (selection: DownloadSelection) => void;
}

export function DownloadEncoding({ facts, options, selection, onSelect }: DownloadEncodingProps) {
  const unchanged = selection.target.size === undefined;
  return (
    <fieldset disabled={unchanged} className="space-y-2">
      <legend className="sr-only">Color and format</legend>
      <div className="flex flex-wrap gap-3">
        <EncodingField
          label="Color"
          value={unchanged ? 'original' : options.color?.value}
          choices={unchanged ? only(`${colorName(facts)} (original)`) : options.colors}
          unavailable="only unchanged"
          onChange={(color) => onSelect({ ...selection, color })}
        />
        <EncodingField
          label="Format"
          value={unchanged ? 'original' : options.format?.value}
          choices={unchanged ? only(formatName(facts.format)) : options.formats}
          unavailable="not in this color"
          onChange={(format) => onSelect({ ...selection, format })}
        />
      </div>
      {unchanged && (
        <p className="text-xs text-muted-foreground">
          The original stays unchanged. Choose a size to change its color or format.
        </p>
      )}
    </fieldset>
  );
}
