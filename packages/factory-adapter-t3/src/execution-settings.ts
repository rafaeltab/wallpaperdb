import type { McpAuthorization } from './mcp-credential.js';
import { T3AdapterError } from './errors.js';
import { Effect } from 'effect';
import { z } from 'zod';
import {
  Unavailable,
  executionProvider,
  supportsExecutionSettings,
  type ExecutionCatalog,
  type ExecutionConfiguration,
  type ExecutionProvider,
  type ExecutionSettings,
} from '@wallpaperdb/factory-capabilities/job';
import { command, executionSettingsSchema, type Executable } from '@wallpaperdb/factory-platform';
import type { PermissionObservations } from '@wallpaperdb/factory-capabilities/plan';
import { mcpCall, mcpHttpStatus, MissingMcpAuthorization } from './questions.js';
import type { T3Observations } from './observations.js';

interface Configuration {
  binary: Executable;
  project: string;
  projectId: string;
  mcpEndpoint?: string;
  mcpAuthorization?: McpAuthorization;
  observations?: T3Observations;
}
const permissionLevels = ['approval-required', 'auto-accept-edits', 'auto', 'full-access'] as const;
const permission = z.enum(permissionLevels);
const capabilities = z.object({
  runtimeMode: permission,
  providers: z.array(
    z.object({
      providerInstanceId: z.string(),
      constraints: z.array(z.string()),
      runtimeModes: z.array(permission).optional(),
      models: z.array(
        z.object({
          id: z.string(),
          options: z
            .array(
              z.object({ id: z.string(), values: z.array(z.union([z.string(), z.boolean()])) })
            )
            .optional(),
        })
      ),
    })
  ),
});
export function t3PermissionObservations(
  config: Omit<Configuration, 'projectId' | 'observations'> & { timeoutMs?: number }
) {
  return Effect.gen(function* () {
    // Older CLI-only configurations cannot establish MCP access at startup.
    if (!config.mcpEndpoint && !config.mcpAuthorization)
      return { 't3-orchestration': 'unverified' } satisfies PermissionObservations;
    const result = yield* Effect.promise<{
      state: 'granted' | 'missing' | 'unverified';
      reason?: string;
      status?: string;
    }>(async (signal) => {
      const probe = AbortSignal.any([signal, AbortSignal.timeout(config.timeoutMs ?? 3000)]);
      try {
        const { runtimeMode } = capabilities.parse(
          await mcpCall(config, 'orchestrator_capabilities', {}, probe)
        );
        // T3 derives a ceiling above approval-required only for a session holding
        // orchestration:operate, the authority to launch and control threads. A
        // read-only session also reads approval-required, so that proves nothing.
        return { state: runtimeMode === 'approval-required' ? 'unverified' : 'granted' };
      } catch (error) {
        return classifyPermissionProbeFailure(error, probe);
      }
    });
    if (result.reason)
      yield* Effect.logWarning('T3 startup permission unverified', {
        operation: 'orchestrator_capabilities',
        reason: result.reason,
        status: result.status,
      });
    return { 't3-orchestration': result.state } satisfies PermissionObservations;
  }).pipe(Effect.withSpan('factory.t3.startup-permissions'));
}

function classifyPermissionProbeFailure(error: unknown, probe: AbortSignal) {
  const { code, status } = permissionProbeDiagnostics(error);
  if (
    error instanceof MissingMcpAuthorization ||
    code === 'ENOENT' ||
    code === 'EACCES' ||
    status === '401' ||
    status === '403'
  )
    return { state: 'missing' } as const;
  return {
    state: 'unverified',
    reason: permissionProbeWarningReason(error, probe.aborted, status),
    status,
  } as const;
}

function permissionProbeDiagnostics(error: unknown) {
  if (!(error instanceof Error)) return { code: undefined, status: undefined };
  const code = 'code' in error ? error.code : undefined;
  return { code, status: mcpHttpStatus(error) };
}

function permissionProbeWarningReason(
  error: unknown,
  aborted: boolean,
  status: string | undefined
) {
  if (aborted) return 'deadline-or-interruption';
  if (status) return 'http-request-failed';
  if (error instanceof SyntaxError || error instanceof z.ZodError)
    return 'unexpected-provider-response';
  return 'capability-request-failed';
}

export function t3ExecutionConfiguration(config: Configuration): ExecutionConfiguration {
  return {
    catalog: (requested) =>
      Effect.tryPromise({
        try: (signal) => readCatalog(config, signal, requested),
        catch: (cause) => new Unavailable({ operation: 'execution-capabilities', cause }),
      }).pipe(
        Effect.tapError(Effect.logError),
        Effect.withSpan('factory.t3.execution-capabilities')
      ),
  };
}

/** How each supported T3 provider names the factory's generic execution controls. */
const providerOptions = {
  codex: {
    label: 'Codex',
    effort: 'reasoningEffort',
    mode: { id: 'serviceTier', standard: 'default', fast: 'priority', observed: 'serviceTier' },
    reportsUltracode: false,
  },
  claudeAgent: {
    label: 'Claude',
    effort: 'effort',
    mode: { id: 'fastMode', standard: false, fast: true, observed: 'fastMode' },
    reportsUltracode: true,
  },
  antigravity: {
    label: 'Antigravity',
    effort: 'thought_level',
    mode: null,
    reportsUltracode: false,
  },
} as const satisfies Record<
  ExecutionProvider,
  {
    label: string;
    effort: string;
    /** `observed` names the reported field: a service tier string or a fast-mode switch. Null means the provider exposes no mode option. */
    mode: {
      id: string;
      standard: string | boolean;
      fast: string | boolean;
      observed: 'serviceTier' | 'fastMode';
    } | null;
    reportsUltracode: boolean;
  }
>;
const isExecutionProvider = (key: string): key is ExecutionProvider =>
  Object.hasOwn(providerOptions, key);
const executionProviders = Object.keys(providerOptions).filter(isExecutionProvider);
type CapabilityProvider = z.infer<typeof capabilities>['providers'][number];
type CapabilityModel = CapabilityProvider['models'][number];

async function readCatalog(
  config: Configuration,
  signal?: AbortSignal,
  requested?: Pick<ExecutionSettings, 'provider' | 'model'>
): Promise<ExecutionCatalog> {
  const result = capabilities.parse(await mcpCall(config, 'orchestrator_capabilities', {}, signal));
  const ceiling = permissionLevels.indexOf(result.runtimeMode);
  const available = (providers: CapabilityProvider[], id: ExecutionProvider) =>
    providers.find((p) => p.providerInstanceId === id && !p.constraints.length);
  const providers = executionProviders.flatMap((id) => {
    const provider = available(result.providers, id);
    return provider ? [{ id, provider, models: [...provider.models] }] : [];
  });
  if (!providers.length)
    throw new T3AdapterError({
      message:
        'No supported T3 provider is available. Enable Codex, Claude or Antigravity in the T3 provider configuration.',
    });
  const wanted = requested && providers.find((p) => p.id === executionProvider(requested));
  if (wanted && requested && !wanted.models.some((model) => model.id === requested.model)) {
    const searched = capabilities.parse(
      await mcpCall(config, 'orchestrator_capabilities', { search: requested.model }, signal)
    );
    const selected = available(searched.providers, wanted.id)?.models.find(
      (model) => model.id === requested.model
    );
    if (selected) wanted.models.push(selected);
  }
  return {
    providers: providers.map(({ id, provider, models }) => ({
      id,
      models: models.map((model) => catalogModel(id, model)),
      permissionLevels: (provider.runtimeModes ?? permissionLevels).filter(
        (level) => permissionLevels.indexOf(level) <= ceiling
      ),
    })),
  };
}

function catalogModel(provider: ExecutionProvider, model: CapabilityModel) {
  const optionNames = providerOptions[provider];
  const values = (id: string) => model.options?.find((o) => o.id === id)?.values ?? [];
  const mode = optionNames.mode;
  const modes = mode ? values(mode.id) : [];
  return {
    id: model.id,
    efforts: values(optionNames.effort).filter((v): v is string => typeof v === 'string'),
    modes: mode
      ? [
          ...(modes.includes(mode.standard) ? ['standard' as const] : []),
          ...(modes.includes(mode.fast) ? ['fast' as const] : []),
        ]
      : [],
    ...(optionNames.reportsUltracode && values('ultracode').includes(true)
      ? { ultracode: true }
      : {}),
  };
}

function launchOptions(settings: ExecutionSettings) {
  const optionNames = providerOptions[executionProvider(settings)];
  return [
    ...(settings.effort === null ? [] : [{ id: optionNames.effort, value: settings.effort }]),
    ...(settings.mode === null || !optionNames.mode
      ? []
      : [{ id: optionNames.mode.id, value: optionNames.mode[settings.mode] }]),
    ...(settings.ultracode == null ? [] : [{ id: 'ultracode', value: settings.ultracode }]),
  ];
}
export async function prepareExecution(
  config: Configuration,
  request: { title: string; message: string; base?: string; branch?: string },
  settings: ExecutionSettings | undefined,
  signal?: AbortSignal
) {
  if (!settings) {
    return async (launchSignal: AbortSignal | undefined = signal) =>
      JSON.parse(
        await command(
          config.binary,
          [
            'thread',
            'start',
            config.projectId,
            request.base ? request.message : '-',
            '--title',
            request.title,
            '--provider',
            'codex',
            '--model',
            'gpt-6.1-sol',
            ...(request.base ? ['--worktree', request.base, '--branch', request.branch ?? ''] : []),
            '--json',
          ],
          config.project,
          launchSignal,
          undefined,
          request.base ? undefined : request.message
        )
      );
  }
  const catalog = await readCatalog(config, signal, settings);
  if (!supportsExecutionSettings(catalog, settings)) {
    throw new T3AdapterError({
      message:
        'Saved execution settings are unavailable. Refresh Factory settings and select a supported model, effort, mode and permission level.',
    });
  }
  return (launchSignal: AbortSignal | undefined = signal) =>
    mcpCall(
      config,
      't3_thread_launch',
      {
        projectId: config.projectId,
        title: request.title,
        message: request.message,
        modelSelection: {
          instanceId: executionProvider(settings),
          model: settings.model,
          options: launchOptions(settings),
        },
        ...(settings.permissionLevel === null ? {} : { runtimeMode: settings.permissionLevel }),
        ...(request.base
          ? {
              workspaceStrategy: {
                type: 'worktree',
                baseRef: request.base,
                branch: request.branch,
                startFromOrigin: false,
              },
            }
          : {}),
      },
      launchSignal
    );
}
export function retainedExecution(value: unknown): ExecutionSettings | undefined {
  return value == null ? undefined : executionSettingsSchema.parse(value);
}
export function executionInstructions(settings?: ExecutionSettings) {
  if (!settings) return 'All agents and fresh independent reviewers use gpt-6.1-sol.';
  const provider = executionProvider(settings);
  const options = launchOptions(settings).map(
    ({ id, value }) => `${id}: ${typeof value === 'string' ? `'${value}'` : value}`
  );
  return `All agents and fresh independent reviewers use ${providerOptions[provider].label} model ${settings.model} on T3 provider instance ${provider}. These factory execution settings override skill model defaults. Preserve them for independent reviews: target.options = {${options.join(', ')}}. ${settings.permissionLevel === null ? 'Inherit the owning thread permission level.' : `Use permission level ${settings.permissionLevel}; do not broaden it.`}`;
}

export async function observeExecutionSettings(
  config: Configuration,
  threadId: string,
  execution: ExecutionSettings,
  signal?: AbortSignal
) {
  const provider = executionProvider(execution);
  const result = z
    .object({
      threadId: z.literal(threadId),
      runtimeMode: permission,
      modelSelection: z.object({
        instanceId: z.literal(provider),
        model: z.string(),
        options: z
          .array(z.object({ id: z.string(), value: z.union([z.string(), z.boolean()]) }))
          .optional(),
      }),
    })
    .parse(await mcpCall(config, 't3_thread_configure', { threadId }, signal));
  const selected = (id: string) => result.modelSelection.options?.find((o) => o.id === id)?.value;
  const text = (id: string) => {
    const value = selected(id);
    return typeof value === 'string' ? value : null;
  };
  const flag = (id: string) => {
    const value = selected(id);
    return typeof value === 'boolean' ? value : null;
  };
  const optionNames = providerOptions[provider];
  const mode = optionNames.mode;
  const fastMode = mode?.observed === 'fastMode';
  return {
    provider,
    model: result.modelSelection.model,
    effort: text(optionNames.effort),
    serviceTier: mode && !fastMode ? text(mode.id) : null,
    ...(fastMode ? { fastMode: flag(mode.id) } : {}),
    ...(optionNames.reportsUltracode ? { ultracode: flag('ultracode') } : {}),
    permissionLevel: result.runtimeMode,
  };
}
