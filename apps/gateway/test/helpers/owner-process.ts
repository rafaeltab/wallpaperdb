import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { z } from 'zod';

const marker = 'OWNER_FIXTURE ';
const ready = z.object({
  url: z.string().url(),
  /** Where a fixture whose application adds no routes takes its test commands. */
  controlUrl: z.string().url().optional(),
});

/** Runs an owning service's compiled test fixture in its own process, so that both applications
 * keep their own dependencies. It ends with its standard input. */
export async function startOwnerProcess(
  app: string,
  fixture: string,
  environment: Record<string, string>
) {
  const child = spawn(process.execPath, [`dist/compiled/test/fixtures/${fixture}.js`], {
    cwd: `../${app}`,
    env: { ...process.env, ...environment },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  let diagnostic = '';
  child.stderr.on('data', (bytes) => {
    diagnostic = (diagnostic + String(bytes)).slice(-65536);
  });
  const stop = async () => {
    child.stdin.end();
    // biome-ignore lint/plugin/noTestSetTimeout: bounds subprocess teardown with a SIGKILL deadline
    const deadline = setTimeout(() => child.kill('SIGKILL'), 10_000);
    await closed;
    clearTimeout(deadline);
  };
  const announced = async () => {
    for await (const line of createInterface({ input: child.stdout }))
      if (line.startsWith(marker)) return ready.parse(JSON.parse(line.slice(marker.length)));
    throw new Error(`The ${app} service stopped before it was ready: ${diagnostic}`);
  };
  // biome-ignore lint/plugin/noTestSetTimeout: bounds subprocess startup with a SIGKILL deadline
  const deadline = setTimeout(() => child.kill('SIGKILL'), 30_000);
  const { url, controlUrl = url } = await announced().finally(() => clearTimeout(deadline));
  child.stdout.resume();
  return { url, controlUrl, stop };
}
