import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execute = promisify(execFile);
async function runCommand(
  binary: string,
  args: readonly string[],
  cwd: string,
  signal?: AbortSignal,
  environment?: NodeJS.ProcessEnv,
  input?: string
): Promise<string> {
  const pending = execute(binary, [...args], {
    cwd,
    env: environment ? { ...process.env, ...environment } : process.env,
    timeout: 30000,
    killSignal: 'SIGKILL',
    maxBuffer: 4 * 1024 * 1024,
    encoding: 'utf8',
    signal,
  });
  const written = new Promise<void>((resolve, reject) => {
    const stdin = pending.child.stdin;
    if (input === undefined || !stdin) return resolve();
    stdin.on('error', (error) => {
      pending.child.kill('SIGKILL');
      reject(error);
    });
    stdin.end(input, resolve);
  });
  const [result] = await Promise.all([pending, written]);
  return result.stdout;
}

export const commands = { run: runCommand };

/** A fixed executable path, or one resolved again for every invocation. */
export type Executable = string | ((signal?: AbortSignal) => Promise<string>);

export async function resolveExecutable(executable: Executable, signal?: AbortSignal) {
  return typeof executable === 'string' ? executable : executable(signal);
}

export async function command(
  executable: Executable,
  args: readonly string[],
  cwd: string,
  signal?: AbortSignal,
  environment?: NodeJS.ProcessEnv,
  input?: string
) {
  const binary = await resolveExecutable(executable, signal);
  return commands.run(binary, args, cwd, signal, environment, input);
}
