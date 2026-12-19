import type { protocol } from '@wallpaperdb/factory-test-fixtures';

type Host = Awaited<ReturnType<typeof protocol>>;

export const mainTip =
  ({ github }: Host) =>
  async (signal?: AbortSignal) => {
    const main = await github.github.readBranchRef('main', { signal });
    if (!main.ok || !main.value.target) throw new Error('The simulated GitHub has no main');
    return main.value.target.oid;
  };
