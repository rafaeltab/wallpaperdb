import { expect, it } from 'vitest';
import {
  McpToolRejected,
  MissingMcpAuthorization,
  requestNotAccepted,
  T3RuntimeUnavailable,
} from '../src/index.js';
import { drivenAdapterUnitTests } from '@wallpaperdb/factory-test-fixtures';
import { argumentsRefusedStderr, requestRefusedStderr } from './fixtures/t3-cli-stderr.js';

// Failure shapes recorded from the T3 0.1.14 `acp-mcp-call` bridge against a scripted endpoint.
const bridge = (message: string, cause = '') =>
  Object.assign(new Error('Command failed'), {
    code: 1,
    stderr: `AcpMcpBridgeError: ${message}\n    at callTool (file:///t3/main.js:1:1) {\n  ${cause}\n}\n`,
  });

it.each([
  [new T3RuntimeUnavailable('state-missing', '/t3'), 'T3 runtime unavailable (state-missing)'],
  [new MissingMcpAuthorization(), 'T3 MCP authorization is unavailable'],
  [
    Object.assign(new Error('spawn t3 ENOENT'), { code: 'ENOENT', syscall: 'spawn t3' }),
    'T3 CLI could not start (ENOENT)',
  ],
  [
    bridge('T3 Code MCP endpoint responded with HTTP 401.'),
    'T3 rejected the request with HTTP 401',
  ],
  [
    bridge('T3 Code MCP endpoint responded with HTTP 403.'),
    'T3 rejected the request with HTTP 403',
  ],
  [
    bridge('T3 Code MCP tools/call failed: {"code":-32602,"message":"message: maximum length"}'),
    'T3 rejected the request with -32602',
  ],
  [
    Object.assign(new Error('Command failed'), {
      stderr: '{"code":-32601,"message":"Method not found"}\n',
    }),
    'T3 rejected the request with -32601',
  ],
  [
    Object.assign(new Error('Command failed'), { code: 1, stderr: argumentsRefusedStderr }),
    'T3 refused the arguments',
  ],
  [
    bridge(
      'fetch failed',
      "[cause]: Error: connect ECONNREFUSED 127.0.0.1:1\n    errno: -111,\n    code: 'ECONNREFUSED',\n    syscall: 'connect',"
    ),
    'T3 refused the connection',
  ],
  [
    new McpToolRejected('invalid_request', 'Project is unknown. No thread was created.'),
    'T3 declined the launch',
  ],
])('proves a request T3 never acted on had no effect', drivenAdapterUnitTests, (cause, reason) => {
  expect(requestNotAccepted(cause)).toBe(reason);
});

it.each([
  ['a timeout', Object.assign(new Error('timed out'), { code: 'ETIMEDOUT', killed: true })],
  ['an interrupted request', Object.assign(new Error('aborted'), { code: 'ABORT_ERR' })],
  ['a server error', bridge('T3 Code MCP endpoint responded with HTTP 500.')],
  ['a gateway error', bridge('T3 Code MCP endpoint responded with HTTP 502.')],
  [
    'a reset connection',
    bridge(
      'fetch failed',
      "[cause]: Error: read ECONNRESET\n    code: 'ECONNRESET',\n    syscall: 'read',"
    ),
  ],
  [
    'an internal JSON-RPC error',
    bridge('T3 Code MCP tools/call failed: {"code":-32603,"message":"Internal error"}'),
  ],
  [
    'a refused request whose code the CLI does not print',
    Object.assign(new Error('Command failed'), { code: 1, stderr: requestRefusedStderr }),
  ],
  [
    'an invalid request with no stated outcome',
    new McpToolRejected('invalid_request', 'Thread is busy.'),
  ],
  [
    'a tool failure T3 does not call a rejection',
    new McpToolRejected('internal', 'Launch failed.'),
  ],
  ['an unreadable reply', new SyntaxError('Unexpected end of JSON input')],
  ['an unrecognised failure', new Error('unexpected')],
])('keeps %s unknown because T3 may have acted', drivenAdapterUnitTests, (_name, cause) => {
  expect(requestNotAccepted(cause)).toBeUndefined();
});
