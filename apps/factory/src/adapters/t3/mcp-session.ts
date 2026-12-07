import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { command } from '../../platform/index.js';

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

/** Credentials, response bodies and CLI output never enter this error or its cause. */
export class McpSessionIssueFailed extends Error {
  constructor(readonly step: string) {
    super(`Unable to issue a T3 MCP session (${step})`);
  }
}
class RejectedClient extends Error {}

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
const token = z.object({
  access_token: z.string().min(1),
  token_type: z.literal('Bearer'),
  expires_in: z.number().int().positive(),
  scope: z.string(),
});
const capabilities = z.object({ structuredContent: z.object({ runtimeMode: z.string() }) });

export function t3McpSessionIssuer(config: {
  binary: string;
  project: string;
  endpoint: string;
  authBaseDir?: string;
  now?: () => number;
}): McpSessionIssuer {
  const now = config.now ?? Date.now;
  const origin = new URL(config.endpoint).origin;
  const location = config.authBaseDir ? ['--base-dir', config.authBaseDir] : [];
  const post = async (path: string, body: object, form = false) => {
    const response = await fetch(new URL(path, origin), {
      method: 'POST',
      headers: { 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json' },
      body: form
        ? new URLSearchParams(body as Record<string, string>).toString()
        : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const text = await response.text();
    return { status: response.status, body: text ? (JSON.parse(text) as unknown) : null };
  };
  const step = async <T>(name: string, run: () => Promise<T>) => {
    try {
      return await run();
    } catch (error) {
      if (error instanceof RejectedClient || error instanceof McpSessionIssueFailed) throw error;
      throw new McpSessionIssueFailed(name);
    }
  };
  const register = () =>
    step('register', async () => {
      const result = await post('/oauth/mcp/register', {
        client_name: 'WallpaperDB factory',
        redirect_uris: [callback],
        token_endpoint_auth_method: 'none',
      });
      if (result.status !== 201) throw new McpSessionIssueFailed('register');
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
        const result = await post('/oauth/mcp/decision', {
          authorization,
          decision: { _tag: 'pairing-code', access, code: code.credential },
        });
        if (result.status === 400) throw new RejectedClient();
        if (result.status !== 200) throw new McpSessionIssueFailed('approval');
        consumed = true;
        const redirect = new URL(decision.parse(result.body).redirectTo);
        if (
          `${redirect.origin}${redirect.pathname}` !== callback ||
          redirect.searchParams.get('state') !== authorization.state
        )
          throw new McpSessionIssueFailed('approval');
        return z.string().min(1).parse(redirect.searchParams.get('code'));
      });
      return await step('token', async () => {
        const result = await post(
          '/oauth/mcp/token',
          {
            grant_type: 'authorization_code',
            code: approved,
            redirect_uri: callback,
            client_id: clientId,
            code_verifier: verifier,
            resource: config.endpoint,
          },
          true
        );
        if (result.status !== 200) throw new McpSessionIssueFailed('token');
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
  const revoke = async (value: string) => {
    try {
      await post('/oauth/mcp/revoke', { token: value }, true);
    } catch {
      throw new McpSessionIssueFailed('revoke');
    }
  };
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
  return {
    revoke,
    async issue(retained) {
      let clientId = retained ?? (await register());
      let issued: z.infer<typeof token>;
      try {
        issued = await authorize(clientId);
      } catch (error) {
        // An unknown or forgotten client is registered again once.
        if (!(error instanceof RejectedClient) || !retained)
          throw error instanceof RejectedClient ? new McpSessionIssueFailed('approval') : error;
        clientId = await register();
        issued = await authorize(clientId).catch((retry: unknown) => {
          throw retry instanceof RejectedClient ? new McpSessionIssueFailed('approval') : retry;
        });
      }
      try {
        await verifyCeiling(issued.access_token);
      } catch (error) {
        await revoke(issued.access_token).catch(() => undefined);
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
