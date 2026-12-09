import { commands } from '@wallpaperdb/factory-platform';
import { runProtocol } from './protocol.js';

export function inProcessT3Reads(
  repository: string,
  configFiles: ReadonlyMap<string, string>
): typeof commands.run {
  const runCommand = commands.run;
  const authenticated = new Set<string>();
  return async (...call) => {
    const [binary, args, cwd, signal, environment, input] = call;
    const configFile = configFiles.get(binary);
    const [group, method, target, flag, value, format] = args;
    const threadRead =
      group === 'thread' &&
      ((method === 'list' &&
        target === '--project' &&
        flag === 'project-id' &&
        value === '--json' &&
        args.length === 5) ||
        (method === 'show' &&
          ((flag === '--json' && args.length === 4) ||
            (flag === '--messages' && format === '--json' && args.length === 6))));
    const mcpRead =
      group === 'acp-mcp-call' &&
      (method === 't3_thread_read' || method === 't3_thread_list') &&
      args.length === 3;
    if (
      !configFile ||
      cwd !== repository ||
      input !== undefined ||
      signal?.aborted ||
      (!threadRead && !mcpRead)
    )
      return runCommand(...call);

    // Check the authenticated child environment once for each fixture binary.
    if (mcpRead && environment !== undefined && !authenticated.has(binary)) {
      const stdout = await runCommand(...call);
      authenticated.add(binary);
      return stdout;
    }

    let stdout = '',
      stderr = '';
    const code = await runProtocol(
      { ...environment, FACTORY_FIXTURE: configFile },
      [process.execPath, 't3', ...args],
      {
        log: (message) => (stdout += `${message}\n`),
        error: (message) => (stderr += `${message}\n`),
      },
      signal
    ).catch((error: unknown) => {
      stderr += `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`;
      return 1;
    });
    const cmd = [binary, ...args].join(' ');
    if (signal?.aborted)
      throw Object.assign(new Error('The operation was aborted', { cause: signal.reason }), {
        name: 'AbortError',
        code: 'ABORT_ERR',
        cmd,
        stdout,
        stderr,
      });
    if (code !== 0)
      throw Object.assign(new Error(`Command failed: ${cmd}\n${stderr}`), {
        code,
        cmd,
        killed: false,
        signal: null,
        stdout,
        stderr,
      });
    return stdout;
  };
}
