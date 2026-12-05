import { useId } from 'react';
import type { Board } from './model.js';
type Settings = NonNullable<Board['meta']['factory']['execution']>;
export const inheritedExecution: Settings = {
  model: 'gpt-6.1-sol',
  effort: null,
  mode: null,
  permissionLevel: null,
};
const permissionLabels = {
  'approval-required': 'Approval required',
  'auto-accept-edits': 'Automatically approve edits',
  auto: 'Automatic within sandbox',
  'full-access': 'Full access without approvals',
};
const inherited = 'Inherited/default';

export function ExecutionControls({
  settings,
  catalog,
  change,
}: {
  settings: Settings;
  catalog: Board['meta']['factory']['executionCatalog'];
  change: (settings: Settings) => void;
}) {
  const modelChoicesId = useId();
  const model = catalog?.models.find((m) => m.id === settings.model);
  const disabled = !catalog;
  const modelUnavailableReason = model ? 'unavailable' : 'verify on save';
  return (
    <fieldset>
      <legend>Execution settings</legend>
      {disabled && (
        <p role="status">
          Execution choices are unavailable. Check the T3 connection. Scheduling controls can still
          be saved.
        </p>
      )}
      <label>
        Model
        <input
          aria-label="Model"
          list={modelChoicesId}
          required
          maxLength={200}
          disabled={disabled}
          value={settings.model}
          onChange={(e) => change({ ...settings, model: e.target.value })}
        />
        <datalist id={modelChoicesId}>
          {catalog?.models.map((m) => (
            <option key={m.id} value={m.id} />
          ))}
        </datalist>
      </label>
      <p>
        Type a supported model ID if it is missing from suggestions. Save the model to load its
        available effort and mode choices.
      </p>
      <ExecutionSelect
        label="Reasoning effort"
        disabled={disabled}
        value={settings.effort}
        choices={model?.efforts}
        unavailableReason={modelUnavailableReason}
        onChange={(value) => change({ ...settings, effort: value || null })}
      />
      <ExecutionSelect
        label="Execution mode"
        disabled={disabled}
        value={settings.mode}
        choices={model?.modes}
        unavailableReason={modelUnavailableReason}
        labelChoice={(mode) => (mode === 'fast' ? 'Fast' : 'Standard')}
        onChange={(value) =>
          change({
            ...settings,
            mode: value === 'standard' || value === 'fast' ? value : null,
          })
        }
      />
      <ExecutionSelect
        label="Permission level"
        disabled={disabled}
        value={settings.permissionLevel}
        choices={catalog?.permissionLevels}
        unavailableReason="unavailable"
        labelChoice={(level) => permissionLabels[level]}
        onChange={(value) =>
          change({
            ...settings,
            permissionLevel: catalog?.permissionLevels.find((level) => level === value) ?? null,
          })
        }
      />
      <p>
        Fast requests priority processing, independently of reasoning effort. Inherited values use
        T3 defaults.
      </p>
      <p>
        Permissions control file and command access and approval prompts. T3 restrictions still
        apply; supervised modes may wait for your approval.
      </p>
      <p>
        Changes apply to new jobs and planner or recovery launches. Existing jobs, stages and
        retries keep their captured settings.
      </p>
    </fieldset>
  );
}

function ExecutionSelect<Choice extends string>({
  label,
  disabled,
  value,
  choices = [],
  unavailableReason,
  labelChoice,
  onChange,
}: {
  label: string;
  disabled: boolean;
  value: Choice | null;
  choices?: readonly Choice[];
  unavailableReason: 'unavailable' | 'verify on save';
  labelChoice?: (choice: Choice) => string;
  onChange: (value: string) => void;
}) {
  return (
    <label>
      {label}
      <select
        aria-label={label}
        disabled={disabled}
        value={value ?? ''}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">{inherited}</option>
        {value && !choices.includes(value) && (
          <option value={value}>
            {value} ({unavailableReason})
          </option>
        )}
        {choices.map((choice) => (
          <option key={choice} value={choice}>
            {labelChoice ? labelChoice(choice) : choice}
          </option>
        ))}
      </select>
    </label>
  );
}

type ObservedExecution = {
  model: string;
  effort: string | null;
  serviceTier: string | null;
  permissionLevel: string;
};

type ExecutionLabels = {
  model: string;
  effort: string;
  mode: string;
  permissionLevel: string;
};

const unknown = 'Unknown';
const effectiveUnknown = 'Inherited/default (effective value unknown)';
const unknownExecution: ExecutionLabels = {
  model: unknown,
  effort: unknown,
  mode: unknown,
  permissionLevel: unknown,
};

export function ExecutionSummary({
  settings,
  observed,
  observedModel,
}: {
  settings: Settings | undefined;
  observedModel?: string;
  observed?: ObservedExecution;
}) {
  return (
    <div>
      <ExecutionSummaryRow label="Captured" labels={capturedLabels(settings)} />
      <ExecutionSummaryRow label="Observed" labels={observedLabels(observed, observedModel)} />
    </div>
  );
}

function ExecutionSummaryRow({ label, labels }: { label: string; labels: ExecutionLabels }) {
  return (
    <p>
      {label} model: {labels.model}. Effort: {labels.effort}. Mode: {labels.mode}. Permission level:{' '}
      {labels.permissionLevel}.
    </p>
  );
}

function capturedLabels(settings: Settings | undefined): ExecutionLabels {
  if (!settings) return unknownExecution;
  return {
    model: settings.model ?? unknown,
    effort: settings.effort ?? inherited,
    mode: settings.mode ?? inherited,
    permissionLevel: settings.permissionLevel
      ? permissionLabels[settings.permissionLevel]
      : inherited,
  };
}

function observedLabels(
  observed: ObservedExecution | undefined,
  observedModel: string | undefined
): ExecutionLabels {
  const model = observed?.model ?? observedModel ?? unknown;
  if (!observed) return { ...unknownExecution, model };
  return {
    model,
    effort: observed.effort ?? effectiveUnknown,
    mode: observedModeLabel(observed.serviceTier),
    permissionLevel: observed.permissionLevel ?? unknown,
  };
}

function observedModeLabel(tier: string | null) {
  if (tier === 'priority') return 'Fast';
  if (tier === 'default') return 'Standard';
  return tier ?? effectiveUnknown;
}
