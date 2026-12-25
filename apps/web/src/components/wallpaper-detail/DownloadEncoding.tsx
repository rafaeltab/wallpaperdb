import { useId } from 'react';
import { Input } from '@/components/ui/input';
import {
  type CustomSizeInput,
  colorName,
  type DownloadOptions,
  type EncodingRequest,
  formatName,
  isFitMode,
  isTransparencyMode,
  type Original,
} from '@/features/wallpaper-download';
import type { DownloadTarget } from './DownloadSizes';

export interface DownloadSelection extends EncodingRequest {
  readonly target: DownloadTarget;
  readonly custom: CustomSizeInput;
}

interface EncodingFieldProps {
  label: string;
  value?: string;
  choices: DownloadOptions['colors'];
  /** Follows the name of a choice that isn't available. */
  unavailable: string;
  disabled?: boolean;
  onChange: (value: string) => void;
}

function EncodingField({
  label,
  value,
  choices,
  unavailable,
  disabled,
  onChange,
}: EncodingFieldProps) {
  return (
    <label className="grid min-w-0 flex-1 basis-40 gap-1.5 text-xs font-medium">
      {label}
      <select
        value={value}
        disabled={disabled}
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

interface HexColorFieldProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
}

function HexColorField({ label, value, onChange }: HexColorFieldProps) {
  const id = useId();
  const swatch = /^#[0-9a-f]{6}$/i.test(value) ? value : '#000000';
  return (
    <div className="grid min-w-0 flex-1 basis-40 gap-1.5 text-xs font-medium">
      <label htmlFor={id}>{label}</label>
      <div className="flex items-center gap-2">
        <input
          type="color"
          aria-hidden
          tabIndex={-1}
          value={swatch}
          onChange={(event) => onChange(event.target.value)}
          className="h-11 w-10 shrink-0 cursor-pointer rounded-md border border-input bg-background p-1 sm:h-9"
        />
        <Input
          id={id}
          className="h-11 min-w-0 flex-1 font-mono text-sm sm:h-9"
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      </div>
    </div>
  );
}

const only = (label: string) => [{ value: 'original', label, available: true }];

interface PaddingControlsProps {
  options: DownloadOptions;
  selection: DownloadSelection;
  onSelect: (selection: DownloadSelection) => void;
}

function PaddingControls({ options, selection, onSelect }: PaddingControlsProps) {
  const padding = selection.padding ?? '#000000';
  const transparentSelected = padding === 'transparent';
  const showMode = options.transparentPaddingAvailable || transparentSelected;
  return (
    <>
      {showMode && (
        <EncodingField
          label="Padding"
          value={transparentSelected ? 'transparent' : 'color'}
          choices={[
            { value: 'color', label: 'Color', available: true },
            {
              value: 'transparent',
              label: 'Transparent',
              available: options.transparentPaddingAvailable,
            },
          ]}
          unavailable="not in this format"
          onChange={(mode) =>
            onSelect({
              ...selection,
              padding: mode === 'transparent' ? 'transparent' : '#000000',
            })
          }
        />
      )}
      {!transparentSelected && (
        <HexColorField
          label="Padding color"
          value={padding}
          onChange={(value) => onSelect({ ...selection, padding: value })}
        />
      )}
    </>
  );
}

interface AdvancedFieldsProps {
  options: DownloadOptions;
  selection: DownloadSelection;
  unchanged: boolean;
  singleAxis: boolean;
  onSelect: (selection: DownloadSelection) => void;
}

function FitFields({ options, selection, unchanged, singleAxis, onSelect }: AdvancedFieldsProps) {
  const showPadding = !unchanged && options.fit === 'contain' && !singleAxis;
  return (
    <>
      {options.fits.length > 0 && (
        <EncodingField
          label="Fit"
          value={options.fit}
          choices={options.fits}
          unavailable="not available"
          disabled={unchanged || singleAxis}
          onChange={(fit) => {
            if (isFitMode(fit)) onSelect({ ...selection, fit });
          }}
        />
      )}
      {showPadding && (
        <PaddingControls options={options} selection={selection} onSelect={onSelect} />
      )}
    </>
  );
}

function ColorDepthFields({
  options,
  selection,
  onSelect,
}: Pick<AdvancedFieldsProps, 'options' | 'selection' | 'onSelect'>) {
  const activeRange = options.color?.value.split(':')[0];
  return (
    <>
      {options.gamuts.length > 1 && (
        <EncodingField
          label="Gamut"
          value={options.gamut?.value}
          choices={options.gamuts}
          unavailable={`not in ${activeRange?.toUpperCase() ?? 'this range'}`}
          onChange={(gamut) =>
            onSelect({
              ...selection,
              color: activeRange ? `${activeRange}:${gamut}` : selection.color,
            })
          }
        />
      )}
      {options.depths.length > 0 && (
        <EncodingField
          label="Depth"
          value={options.depth}
          choices={options.depths}
          unavailable="not in this format"
          onChange={(depth) => onSelect({ ...selection, depth })}
        />
      )}
    </>
  );
}

function MotionAlphaFields({
  options,
  selection,
  unchanged,
  onSelect,
}: Omit<AdvancedFieldsProps, 'singleAxis'>) {
  return (
    <>
      {options.motions.length > 0 && (
        <EncodingField
          label="Motion"
          value={options.motion}
          choices={options.motions}
          unavailable="not in this format"
          onChange={(motion) => {
            if (motion === 'animated' || motion === 'static') onSelect({ ...selection, motion });
          }}
        />
      )}
      {options.transparencies.length > 0 && (
        <EncodingField
          label="Transparency"
          value={options.transparency}
          choices={options.transparencies}
          unavailable="not in this format"
          onChange={(transparency) => {
            if (!isTransparencyMode(transparency)) return;
            onSelect({
              ...selection,
              transparency,
              ...(transparency === 'background' && !selection.background
                ? { background: '#ffffff' }
                : {}),
            });
          }}
        />
      )}
      {!unchanged && options.transparency === 'background' && (
        <HexColorField
          label="Background color"
          value={selection.background ?? '#ffffff'}
          onChange={(background) => onSelect({ ...selection, background })}
        />
      )}
    </>
  );
}

interface DownloadEncodingProps {
  facts: Original;
  options: DownloadOptions;
  selection: DownloadSelection;
  expanded: boolean;
  singleAxis: boolean;
  onSelect: (selection: DownloadSelection) => void;
}

function encodingHint(
  unchanged: boolean,
  expanded: boolean,
  singleAxis: boolean,
  hasFits: boolean
) {
  if (unchanged)
    return 'The original stays unchanged. Choose a size to change its color or format.';
  return expanded && singleAxis && hasFits
    ? 'Fit applies when both width and height are set.'
    : undefined;
}

export function DownloadEncoding({
  facts,
  options,
  selection,
  expanded,
  singleAxis,
  onSelect,
}: DownloadEncodingProps) {
  const unchanged = selection.target.id === 'original';
  const hint = encodingHint(unchanged, expanded, singleAxis, options.fits.length > 0);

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
        {expanded && (
          <>
            <FitFields
              options={options}
              selection={selection}
              unchanged={unchanged}
              singleAxis={singleAxis}
              onSelect={onSelect}
            />
            <ColorDepthFields options={options} selection={selection} onSelect={onSelect} />
            <MotionAlphaFields
              options={options}
              selection={selection}
              unchanged={unchanged}
              onSelect={onSelect}
            />
          </>
        )}
      </div>
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </fieldset>
  );
}
