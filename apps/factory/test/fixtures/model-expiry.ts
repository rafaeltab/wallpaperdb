import { readFile } from 'node:fs/promises';
import { vi } from 'vitest';
import type { protocol } from '@wallpaperdb/factory-test-fixtures';

export async function expireModel(host: Awaited<ReturnType<typeof protocol>>, elapsed: number) {
  const at = Date.now() + elapsed;
  const saved = JSON.parse(await readFile(host.configFile, 'utf8'));
  // The controlled provider confirms this run ended after expiry. Advancing the
  // observer's clock alone cannot establish when a terminal model actually ended.
  await host.save({
    ...saved,
    planner: { ...saved.planner, completedAt: new Date(at).toISOString() },
  });
  vi.setSystemTime(at);
}
