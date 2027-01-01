import { z } from 'zod';
import { MissingMcpAuthorization } from './mcp-credential.js';
import { T3RuntimeUnavailable } from './runtime.js';

/** T3 answered a tool call with an error result instead of performing it. */
export class McpToolRejected extends Error {
  readonly _tag = 'McpToolRejected';
  constructor(
    readonly code: string | undefined,
    readonly detail: string | undefined
  ) {
    super('T3 MCP request failed');
    this.name = 'McpToolRejected';
  }
}

// Protocol errors raised while decoding or routing a request, before any tool runs.
const protocolRejections = new Set([-32700, -32600, -32601, -32602]);
const rpcError = z.object({ code: z.number().int(), message: z.string() });
const spawnFailure = z.object({ code: z.string(), syscall: z.string().startsWith('spawn') });

/**
 * Why a failed T3 request provably had no effect, or undefined when it may have.
 *
 * Only evidence that precedes the request or that T3 states itself counts: the CLI
 * never ran, the connection was refused, or T3 answered with an explicit rejection.
 * Timeouts, lost replies, server errors and unrecognised failures stay unknown.
 */
export function requestNotAccepted(cause: unknown): string | undefined {
  if (cause instanceof T3RuntimeUnavailable) return `T3 runtime unavailable (${cause.reason})`;
  if (cause instanceof MissingMcpAuthorization) return 'T3 MCP authorization is unavailable';
  if (cause instanceof McpToolRejected) return toolRejection(cause);
  const spawn = spawnFailure.safeParse(cause);
  if (spawn.success) return `T3 CLI could not start (${spawn.data.code})`;
  const stderr = z.object({ stderr: z.string() }).safeParse(cause);
  return stderr.success ? cliRejection(stderr.data.stderr) : undefined;
}

function toolRejection(cause: McpToolRejected) {
  // T3 states this itself for launches it declines.
  // An error code alone says nothing about whether the tool had already acted.
  return cause.detail?.includes('No thread was created') ? 'T3 declined the launch' : undefined;
}

function cliRejection(stderr: string) {
  const status = /T3 Code MCP endpoint responded with HTTP (\d{3})\./.exec(stderr)?.[1];
  // Authentication and authorization are settled before a tool is dispatched.
  if (status === '401' || status === '403') return `T3 rejected the request with HTTP ${status}`;
  const code = rpcRejection(stderr);
  if (code !== undefined) return `T3 rejected the request with ${code}`;
  // The `t3 thread` CLI prints -32602 this way, without the code. It prints every other
  // JSON-RPC error as "refused the request", which can follow a tool that already ran.
  if (/^The server refused the arguments: /m.test(stderr)) return 'T3 refused the arguments';
  // A refused connection carried no request.
  return /code: 'ECONNREFUSED'/.test(stderr) && /syscall: 'connect'/.test(stderr)
    ? 'T3 refused the connection'
    : undefined;
}

function rpcRejection(stderr: string) {
  const bridge = /T3 Code MCP tools\/call failed: (\{.*\})/.exec(stderr)?.[1];
  for (const candidate of [bridge, stderr.trim()]) {
    if (!candidate) continue;
    try {
      const parsed = rpcError.safeParse(JSON.parse(candidate));
      if (parsed.success && protocolRejections.has(parsed.data.code)) return parsed.data.code;
    } catch {
      // Not a JSON-RPC error document.
    }
  }
  return undefined;
}
