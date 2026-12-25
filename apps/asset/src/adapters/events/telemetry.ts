import type { ProjectionInput } from '../../capabilities/catalog/index.js';
/** Deliberate metadata allowlist: no profile text, payload or storage locations. */
export function inputAttributes(input: ProjectionInput | undefined) {
  if (!input) return {};
  return {
    'profile.id': input.profile.id,
    'event.source': input.occurrence.source,
    'event.id': input.occurrence.id,
    ...(input.correlationId ? { 'event.correlation_id': input.correlationId } : {}),
    ...(input.causationId ? { 'event.causation_id': input.causationId } : {}),
    ...(input.causationSource ? { 'event.causation_source': input.causationSource } : {}),
  };
}
