import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

/** The authorization header source for every T3 MCP call. */
export interface McpAuthorization {
  /** The current `Bearer …` header, issuing or renewing it when needed. */
  current(signal?: AbortSignal): Promise<string>;
  /** Called after the endpoint rejected `header`; returns a replacement to retry once. */
  rejected(header: string, signal?: AbortSignal): Promise<string | undefined>;
  /** Records whether an authenticated call succeeded, for health. */
  observed(authenticated: boolean): void;
  health(): McpAuthenticationHealth;
}
export type McpAuthenticationHealth = { state: 'ok' } | { state: 'failing'; since: number };

export class MissingMcpAuthorization extends Error {
  readonly _tag = 'MissingMcpAuthorization';
}
/** Session issuing is unavailable; this does not prove that access was denied. */
export class McpCredentialUnavailable extends Error {
  readonly _tag = 'McpCredentialUnavailable';
}

export function mcpAuthenticationHealthTracker(now: () => number = Date.now) {
  let failingSince: number | undefined;
  return {
    observed(authenticated: boolean) {
      if (authenticated) failingSince = undefined;
      else failingSince ??= now();
    },
    health(): McpAuthenticationHealth {
      return failingSince === undefined
        ? { state: 'ok' }
        : { state: 'failing', since: failingSince };
    },
  };
}

/** An operator-managed file holding the complete authorization header. It is never reissued. */
export function fileMcpAuthorization(path: string, now: () => number = Date.now): McpAuthorization {
  return {
    ...mcpAuthenticationHealthTracker(now),
    async current(signal) {
      signal?.throwIfAborted();
      // Check the opened handle. A pipe at this path must not wait for a writer.
      const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        if (!(await file.stat()).isFile())
          throw new MissingMcpAuthorization('T3 MCP authorization must be a regular file');
        const authorization = (await file.readFile({ encoding: 'utf8', signal })).trim();
        if (!authorization) throw new MissingMcpAuthorization('T3 MCP authorization file is empty');
        return authorization;
      } finally {
        await file.close();
      }
    },
    rejected: async () => undefined,
  };
}
