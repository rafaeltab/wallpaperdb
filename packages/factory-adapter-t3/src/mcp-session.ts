import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { command, type Executable } from '@wallpaperdb/factory-platform';
import { T3RuntimeUnavailable } from './runtime.js';

/**
 * T3's CLI cannot issue an MCP client session with a full-access runtime ceiling; only its
 * OAuth approval can. This module is the single seam that replaces that missing CLI command.
 * It completes the approval headlessly with a one-use pairing code minted through the CLI.
 */
export interface McpSessionIssuer {
  issue(clientId: string | undefined): Promise<IssuedMcpSession>;
  revoke(token: string): Promise<void>;
}
export interface IssuedMcpSession {
  clientId: string;
  token: string;
  expiresAt: number;
}

/**
 * Credentials, response bodies and CLI output never enter this error or its cause. The detail is
 * limited to an HTTP status, an exit code or an error class name.
 */
export class McpSessionIssueFailed extends Error {
  readonly _tag = 'McpSessionIssueFailed';
  constructor(
    readonly step: string,
    readonly detail?: string,
    /** Only another McpSessionIssueFailed, which is equally free of credentials. */
    cause?: unknown
  ) {
    super(
      `Unable to issue a T3 MCP session (${step}${detail ? `: ${detail}` : ''})`,
      cause instanceof McpSessionIssueFailed ? { cause } : undefined
    );
  }
}
function safeDetail(error: unknown) {
  if (!(error instanceof Error)) return undefined;
  const code = 'code' in error ? error.code : undefined;
  return typeof code === 'number' ? `exit code ${code}` : error.name;
}
class RejectedClient extends Error {
  readonly _tag = 'RejectedClient';
}

const callback = 'http://127.0.0.1/wallpaperdb-factory/mcp-callback';
const access = 'full-access';
const scopes = [
  'orchestration:read',
  'orchestration:operate',
  'settings:write',
  'source-control:write',
] as const;
const registered = z.object({ client_id: z.string().min(1) });
const pairing = z.object({ id: z.string().min(1), credential: z.string().min(1) });
const decision = z.object({ redirectTo: z.string().url() });
// T3 reports an unregistered client id with this approval error.
const unknownClient = z.object({ message: z.string().regex(/unknown app/) });
const token = z.object({
  access_token: z.string().min(1),
  token_type: z.literal('Bearer'),
  expires_in: z.number().int().positive(),
  scope: z.string(),
});
const capabilities = z.object({ structuredContent: z.object({ runtimeMode: z.string() }) });

export function t3McpSessionIssuer(config: {
  binary: Executable;
  project: string;
  endpoint: string;
  authBaseDir?: string;
  now?: () => number;
}): McpSessionIssuer {
  const now = config.now ?? Date.now;
  const origin = new URL(config.endpoint).origin;
  const location = config.authBaseDir ? ['--base-dir', config.authBaseDir] : [];
  const send = async (path: string, contentType: string, payload: string) => {
    const response = await fetch(new URL(path, origin), {
      method: 'POST',
      headers: { 'content-type': contentType },
      body: payload,
      signal: AbortSignal.timeout(15000),
    });
    const text = await response.text();
    return { status: response.status, body: text ? (JSON.parse(text) as unknown) : null };
  };
  const postJson = (path: string, body: object) =>
    send(path, 'application/json', JSON.stringify(body));
  const postForm = (path: string, body: Record<string, string>) =>
    send(path, 'application/x-www-form-urlencoded', new URLSearchParams(body).toString());
  const step = async <T>(name: string, run: () => Promise<T>) => {
    try {
      return await run();
    } catch (error) {
      // The runtime error names only its reason and path, so it can be reported as is.
      if (
        error instanceof RejectedClient ||
        error instanceof McpSessionIssueFailed ||
        error instanceof T3RuntimeUnavailable
      )
        throw error;
      throw new McpSessionIssueFailed(name, safeDetail(error));
    }
  };
  const expectStatus = (name: string, actual: number, expected: number) => {
    if (actual !== expected) throw new McpSessionIssueFailed(name, `HTTP ${actual}`);
  };
  const register = () =>
    step('register', async () => {
      const result = await postJson('/oauth/mcp/register', {
        client_name: 'WallpaperDB factory',
        redirect_uris: [callback],
        token_endpoint_auth_method: 'none',
      });
      expectStatus('register', result.status, 201);
      return registered.parse(result.body).client_id;
    });
  const mintPairing = () =>
    step('pairing', async () =>
      pairing.parse(
        JSON.parse(
          await command(
            config.binary,
            [
              'auth',
              'pairing',
              'create',
              ...location,
              '--ttl',
              '1m',
              '--label',
              'WallpaperDB factory MCP approval',
              '--json',
            ],
            config.project
          )
        )
      )
    );
  const revokePairing = async (id: string) => {
    try {
      await command(config.binary, ['auth', 'pairing', 'revoke', id, ...location], config.project);
    } catch {
      // An unused pairing code expires within a minute.
    }
  };
  const authorize = async (clientId: string) => {
    const verifier = randomBytes(32).toString('base64url');
    const authorization = {
      response_type: 'code',
      client_id: clientId,
      redirect_uri: callback,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      state: randomBytes(16).toString('base64url'),
      resource: config.endpoint,
    };
    const code = await mintPairing();
    let consumed = false;
    try {
      const approved = await step('approval', async () => {
        const result = await postJson('/oauth/mcp/decision', {
          authorization,
          decision: { _tag: 'pairing-code', access, code: code.credential },
        });
        if (result.status === 400 && unknownClient.safeParse(result.body).success)
          throw new RejectedClient();
        expectStatus('approval', result.status, 200);
        const redirect = new URL(decision.parse(result.body).redirectTo);
        const approvedCode = redirect.searchParams.get('code');
        // An error redirect leaves the pairing code unused, so it is still revoked.
        if (
          `${redirect.origin}${redirect.pathname}` !== callback ||
          redirect.searchParams.get('state') !== authorization.state ||
          !approvedCode
        )
          throw new McpSessionIssueFailed(
            'approval',
            redirect.searchParams.get('error') ?? undefined
          );
        consumed = true;
        return approvedCode;
      });
      return await step('token', async () => {
        const result = await postForm('/oauth/mcp/token', {
          grant_type: 'authorization_code',
          code: approved,
          redirect_uri: callback,
          client_id: clientId,
          code_verifier: verifier,
          resource: config.endpoint,
        });
        expectStatus('token', result.status, 200);
        const issued = token.parse(result.body);
        const granted = issued.scope.split(' ');
        if (!scopes.every((scope) => granted.includes(scope)))
          throw new McpSessionIssueFailed('token');
        return issued;
      });
    } finally {
      if (!consumed) await revokePairing(code.id);
    }
  };
  const revoke = (value: string) =>
    step('revoke', async () => {
      expectStatus('revoke', (await postForm('/oauth/mcp/revoke', { token: value })).status, 200);
    });
  const verifyCeiling = (value: string) =>
    step('verify', async () => {
      const raw = await command(
        config.binary,
        ['acp-mcp-call', 'orchestrator_capabilities', '{}'],
        config.project,
        undefined,
        { T3_ACP_MCP_ENDPOINT: config.endpoint, T3_ACP_MCP_AUTHORIZATION: `Bearer ${value}` }
      );
      // Factory workers may be configured for full access; a narrower session cannot launch them.
      if (capabilities.parse(JSON.parse(raw)).structuredContent.runtimeMode !== access)
        throw new McpSessionIssueFailed('verify');
    });
  // A client registered during a failed attempt is reused by the next one.
  let registeredClient: string | undefined;
  const registerOnce = async () => {
    registeredClient = await register();
    return registeredClient;
  };
  return {
    revoke,
    async issue(retained) {
      // The client this issuer registered last supersedes a stored one that T3 may have rejected.
      const reused = registeredClient ?? retained;
      let clientId = reused ?? (await registerOnce());
      let issued: z.infer<typeof token>;
      try {
        issued = await authorize(clientId);
      } catch (error) {
        // An unknown or forgotten client is registered again once.
        if (!(error instanceof RejectedClient) || !reused)
          throw error instanceof RejectedClient ? new McpSessionIssueFailed('approval') : error;
        clientId = await registerOnce();
        issued = await authorize(clientId).catch((retry: unknown) => {
          throw retry instanceof RejectedClient ? new McpSessionIssueFailed('approval') : retry;
        });
      }
      try {
        await verifyCeiling(issued.access_token);
      } catch (error) {
        // A narrower session that cannot be revoked is reported, not dropped.
        await revoke(issued.access_token).catch(() => {
          throw new McpSessionIssueFailed('verify', 'unrevoked session', error);
        });
        throw error;
      }
      return {
        clientId,
        token: issued.access_token,
        expiresAt: now() + issued.expires_in * 1000,
      };
    },
  };
}
