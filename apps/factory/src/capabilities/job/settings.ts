import type { ExecutionSettings, ExecutionCatalog } from './contract.js';
/** Records captured before provider selection mean Codex. */
export function executionProvider(settings?: Pick<ExecutionSettings, 'provider'>) {
  return settings?.provider ?? 'codex';
}
export function supportsExecutionSettings(catalog: ExecutionCatalog, settings: ExecutionSettings) {
  const provider = catalog.providers.find((p) => p.id === executionProvider(settings));
  const model = provider?.models.find((m) => m.id === settings.model);
  return (
    !!provider &&
    !!model &&
    (settings.effort === null || model.efforts.includes(settings.effort)) &&
    (settings.mode === null || model.modes.includes(settings.mode)) &&
    (settings.ultracode == null || model.ultracode === true) &&
    (settings.permissionLevel === null ||
      provider.permissionLevels.includes(settings.permissionLevel))
  );
}
