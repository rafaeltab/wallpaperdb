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
type Provider = NonNullable<Settings['provider']>;
const providerLabels: ReadonlyMap<string, string> = new Map(
  Object.entries({
    codex: 'Codex',
    claudeAgent: 'Claude',
    antigravity: 'Antigravity',
  } satisfies Record<Provider, string>)
);
const providerLabel = (provider: string) => providerLabels.get(provider) ?? provider;
/** Providers whose models can offer Claude's ultracode option. */
const hasUltracode = (provider: string) => provider === 'claudeAgent';
/** Settings captured before provider selection mean Codex. */
const providerOf = (settings: Pick<Settings, 'provider'>) => settings.provider ?? 'codex';
/** Compare settings by meaning, so an absent provider or ultracode equals its default. */
export function sameExecution(left: Settings, right: Settings) {
  const normalized = (settings: Settings) =>
    JSON.stringify([
      providerOf(settings),
      settings.model,
      settings.effort,
      settings.mode,
      settings.ultracode ?? null,
      settings.permissionLevel,
    ]);
  return normalized(left) === normalized(right);
}
const ultracodeLabel = (value: boolean | null | undefined) =>
  value == null ? inherited : value ? 'On' : 'Off';

type ExecutionCatalog = Board['meta']['factory']['executionCatalog'];
type ProviderCatalog = NonNullable<ExecutionCatalog>['providers'][number];

function settingsForProvider(next: ProviderCatalog, current: Settings): Settings {
  return {
    provider: next.id,
    model: next.models[0]?.id ?? '',
    effort: null,
    mode: null,
    ...(hasUltracode(next.id) ? { ultracode: null } : {}),
    permissionLevel:
      current.permissionLevel && next.permissionLevels.includes(current.permissionLevel)
        ? current.permissionLevel
        : null,
  };
}

function UltracodeSelect({
  disabled,
  value,
  supported,
  unavailableReason,
  onChange,
}: {
  disabled: boolean;
  value: boolean | null | undefined;
  supported: boolean;
  unavailableReason: 'unavailable' | 'verify on save';
  onChange: (value: boolean | null) => void;
}) {
  return (
    <ExecutionSelect
      label="Ultracode"
      disabled={disabled}
      value={value == null ? null : value ? 'on' : 'off'}
      choices={supported ? (['on', 'off'] as const) : []}
      unavailableReason={unavailableReason}
      labelChoice={(choice) => (choice === 'on' ? 'On' : 'Off')}
      onChange={(next) => onChange(next === '' ? null : next === 'on')}
    />
  );
}

function ProviderField({
  catalog,
  provider,
  providerId,
  disabled,
  onSelect,
}: {
  catalog: ExecutionCatalog;
  provider: ProviderCatalog | undefined;
  providerId: Provider;
  disabled: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <label>
      Provider
      <select
        aria-label="Provider"
        disabled={disabled}
        value={providerId}
        onChange={(event) => onSelect(event.target.value)}
      >
        {!provider && <option value={providerId}>{providerLabel(providerId)} (unavailable)</option>}
        {catalog?.providers.map((p) => (
          <option key={p.id} value={p.id}>
            {providerLabel(p.id)}
          </option>
        ))}
      </select>
    </label>
  );
}

export function ExecutionControls({
  settings,
  catalog,
  change,
}: {
  settings: Settings;
  catalog: ExecutionCatalog;
  change: (settings: Settings) => void;
}) {
  const modelChoicesId = useId();
  const providerId = providerOf(settings);
  const provider = catalog?.providers.find((p) => p.id === providerId);
  const model = provider?.models.find((m) => m.id === settings.model);
  const disabled = !catalog;
  const modelUnavailableReason = model ? 'unavailable' : 'verify on save';
  const selectProvider = (id: string) => {
    const next = catalog?.providers.find((p) => p.id === id);
    if (next) change(settingsForProvider(next, settings));
  };
  return (
    <fieldset>
      <legend>Execution settings</legend>
      {disabled && (
        <p role="status">
          Execution choices are unavailable. Check the T3 connection. Scheduling controls can still
          be saved.
        </p>
      )}
      <ProviderField
        catalog={catalog}
        provider={provider}
        providerId={providerId}
        disabled={disabled}
        onSelect={selectProvider}
      />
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
          {provider?.models.map((m) => (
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
      {(hasUltracode(providerId) || settings.ultracode != null) && (
        <UltracodeSelect
          disabled={disabled}
          value={settings.ultracode}
          supported={Boolean(model?.ultracode)}
          unavailableReason={modelUnavailableReason}
          onChange={(ultracode) => change({ ...settings, ultracode })}
        />
      )}
      <ExecutionSelect
        label="Permission level"
        disabled={disabled}
        value={settings.permissionLevel}
        choices={provider?.permissionLevels}
        unavailableReason="unavailable"
        labelChoice={(level) => permissionLabels[level]}
        onChange={(value) =>
          change({
            ...settings,
            permissionLevel: provider?.permissionLevels.find((level) => level === value) ?? null,
          })
        }
      />
      <p>
        Fast requests Codex priority service or Claude fast mode, independently of reasoning effort.
        Ultracode is a Claude option. Inherited values use T3 defaults.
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
  provider?: string;
  model: string;
  effort: string | null;
  serviceTier: string | null;
  fastMode?: boolean | null;
  ultracode?: boolean | null;
  permissionLevel: string;
};

type ExecutionLabels = {
  provider: string;
  model: string;
  effort: string;
  mode: string;
  ultracode?: string;
  permissionLevel: string;
};

const unknown = 'Unknown';
const effectiveUnknown = 'Inherited/default (effective value unknown)';
const unknownExecution: ExecutionLabels = {
  provider: unknown,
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
      {label} provider: {labels.provider}. Model: {labels.model}. Effort: {labels.effort}. Mode:{' '}
      {labels.mode}.{labels.ultracode ? ` Ultracode: ${labels.ultracode}.` : ''} Permission level:{' '}
      {labels.permissionLevel}.
    </p>
  );
}

function capturedLabels(settings: Settings | undefined): ExecutionLabels {
  if (!settings) return unknownExecution;
  const provider = providerOf(settings);
  return {
    provider: providerLabel(provider),
    model: settings.model ?? unknown,
    effort: settings.effort ?? inherited,
    mode: settings.mode ?? inherited,
    ...(hasUltracode(provider) ? { ultracode: ultracodeLabel(settings.ultracode) } : {}),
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
  // Observations recorded before provider selection were always Codex.
  const provider = observed.provider ?? 'codex';
  return {
    provider: providerLabel(provider),
    model,
    effort: observed.effort ?? effectiveUnknown,
    mode:
      // A missing fast-mode switch, absent or null, leaves the service tier as the report.
      observed.fastMode == null
        ? observedModeLabel(observed.serviceTier)
        : observedFastModeLabel(observed.fastMode),
    ...(observed.ultracode === undefined
      ? {}
      : {
          ultracode:
            observed.ultracode === null ? effectiveUnknown : ultracodeLabel(observed.ultracode),
        }),
    permissionLevel: observed.permissionLevel ?? unknown,
  };
}

function observedFastModeLabel(fastMode: boolean | null) {
  if (fastMode === null) return effectiveUnknown;
  return fastMode ? 'Fast' : 'Standard';
}

function observedModeLabel(tier: string | null) {
  if (tier === 'priority') return 'Fast';
  if (tier === 'default') return 'Standard';
  return tier ?? effectiveUnknown;
}
