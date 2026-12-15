import { answered } from './content-reads.js';
import type { SdkSend } from './sdk-requests.js';
import { GitHubAdapterError } from './errors.js';

export const mainTip =
  (send: SdkSend) =>
  async (signal?: AbortSignal): Promise<string> => {
    const { target } = answered(
      await send('readBranchRef', (read, options) => read('main', options), { signal })
    );
    if (!target)
      throw new GitHubAdapterError({ message: 'GitHub reports no commit at the tip of main' });
    return target.oid;
  };
