import { Cause, Effect, Exit } from 'effect';
import { Unavailable } from '@wallpaperdb/factory-capabilities/job';
import {
  fileMcpAuthorization,
  managedMcpAuthorization,
  t3McpSessionIssuer,
  type McpSessionIssuer,
  t3Runtime,
  T3RuntimeUnavailable,
} from '@wallpaperdb/factory-adapter-t3';
import { resolve } from 'node:path';
import { command } from '@wallpaperdb/factory-platform';

/** Traces session issuing and revocation; their errors carry no credentials. */
function tracedMcpSessionIssuer(
  issuer: McpSessionIssuer,
  run: <A, E>(operation: Effect.Effect<A, E>) => Promise<Exit.Exit<A, E>>
): McpSessionIssuer {
  // A failed operation fails its span; its errors carry no credentials.
  const traced = async <A>(name: string, operation: () => Promise<A>) => {
    const exit = await run(
      Effect.tryPromise({ try: operation, catch: (error) => error }).pipe(Effect.withSpan(name))
    );
    if (Exit.isSuccess(exit)) return exit.value;
    throw Cause.squash(exit.cause);
  };
  return {
    issue: (clientId) => traced('factory.t3.mcp-session.issue', () => issuer.issue(clientId)),
    revoke: (token) => traced('factory.t3.mcp-session.revoke', () => issuer.revoke(token)),
  };
}

export async function startT3Runtime(
  configuration: { FACTORY_T3_HOME: string; FACTORY_T3_BINARY?: string },
  project: string
) {
  const t3 = t3Runtime({
    home: configuration.FACTORY_T3_HOME,
    override: configuration.FACTORY_T3_BINARY,
    compatible: async (binary) => {
      const help = await command(binary, ['thread', 'start', '--help'], project);
      return help.includes('--worktree') && help.includes('--model');
    },
  });
  if (t3.pinsVersion)
    await Effect.runPromise(
      Effect.logWarning('FACTORY_T3_BINARY pins one T3 version; T3 updates will not apply', {
        path: configuration.FACTORY_T3_BINARY,
      })
    );
  try {
    await t3.binary();
  } catch (error) {
    // Factory starts without a usable T3 runtime and reports it through /health, so an
    // operator or a T3 update can repair it without a crash loop.
    if (!(error instanceof T3RuntimeUnavailable)) throw error;
    await Effect.runPromise(
      Effect.logError('T3 runtime unavailable at startup', {
        reason: error.reason,
        path: error.path,
        cause: error.cause ?? error,
      })
    );
  }
  return t3;
}

/** A configured authorization file, else a managed session for a configured MCP endpoint. */
export function startupMcpAuthorization(
  configuration: {
    FACTORY_T3_MCP_AUTHORIZATION_FILE?: string;
    FACTORY_T3_MCP_ENDPOINT?: string;
    FACTORY_T3_AUTH_BASE_DIR?: string;
    FACTORY_STATE: string;
  },
  project: string,
  t3: ReturnType<typeof t3Runtime>,
  observerRuntime: {
    runPromise: <A, E>(operation: Effect.Effect<A, E>) => Promise<A>;
    runPromiseExit: <A, E>(operation: Effect.Effect<A, E>) => Promise<Exit.Exit<A, E>>;
  }
) {
  if (configuration.FACTORY_T3_MCP_AUTHORIZATION_FILE)
    return fileMcpAuthorization(configuration.FACTORY_T3_MCP_AUTHORIZATION_FILE);
  if (!configuration.FACTORY_T3_MCP_ENDPOINT) return undefined;
  return managedMcpAuthorization({
    directory: resolve(configuration.FACTORY_STATE, 'mcp'),
    endpoint: configuration.FACTORY_T3_MCP_ENDPOINT,
    authBaseDir: configuration.FACTORY_T3_AUTH_BASE_DIR,
    issuer: tracedMcpSessionIssuer(
      t3McpSessionIssuer({
        binary: t3.binary,
        project,
        endpoint: configuration.FACTORY_T3_MCP_ENDPOINT,
        authBaseDir: configuration.FACTORY_T3_AUTH_BASE_DIR,
      }),
      (operation) => observerRuntime.runPromiseExit(operation)
    ),
    report: (cause) => {
      void observerRuntime.runPromise(
        Effect.logError(new Unavailable({ operation: 't3-mcp-credential', cause }))
      );
    },
  });
}

export function requireObserverEndpoint(configuration: {
  FACTORY_T3_OBSERVER_ORIGIN?: string;
  FACTORY_T3_MCP_ENDPOINT?: string;
}) {
  const endpoint =
    configuration.FACTORY_T3_OBSERVER_ORIGIN ?? configuration.FACTORY_T3_MCP_ENDPOINT;
  if (!endpoint) throw new Error('Configure FACTORY_T3_OBSERVER_ORIGIN or FACTORY_T3_MCP_ENDPOINT');
  return endpoint;
}
