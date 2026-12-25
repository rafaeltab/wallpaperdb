import { command } from '@wallpaperdb/factory-platform';
import { z } from 'zod';
import { operationPromise } from './settled-promise.js';

/** The commit origin has at the tip of main now, fetched so local ancestry checks can use it.
 * Fetch failure is authoritative. Never substitute a stale tracking ref or configured pin. */
export const fetchedMain = (project: string) =>
  operationPromise('inspect-issue', async (signal) => {
    const observed = await command(
      'git',
      ['ls-remote', '--exit-code', 'origin', 'refs/heads/main'],
      project,
      signal
    );
    const resolved = z
      .string()
      .regex(/^[a-f0-9]{40}$/)
      .parse(observed.trim().split(/\s+/)[0]);
    await command('git', ['fetch', '--no-write-fetch-head', 'origin', resolved], project, signal);
    return resolved;
  });
