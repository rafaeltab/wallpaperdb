import { vi } from 'vitest';

// Sample the real HTTP exporter more frequently when testing availability.
vi.mock(import('effect/unstable/observability'), async (importOriginal) => {
  const observability = await importOriginal();
  return {
    ...observability,
    OtlpMetrics: {
      ...observability.OtlpMetrics,
      layer: (options: Parameters<typeof observability.OtlpMetrics.layer>[0]) =>
        observability.OtlpMetrics.layer({ ...options, exportInterval: '250 millis' }),
    },
  };
});
