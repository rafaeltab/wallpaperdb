import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

export async function persistentT3Reads(directory: string, protocolFile: string) {
  const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
  const worker = new Worker(new URL(`./persistent-protocol-server.${extension}`, import.meta.url), {
    workerData: pathToFileURL(protocolFile).href,
    env: { ...process.env, NODE_V8_COVERAGE: '' },
  });
  let workerFailure: Error | undefined;
  worker.on('error', (error) => {
    workerFailure = error;
  });
  const close = async () => {
    await worker.terminate();
    if (workerFailure) throw workerFailure;
  };
  try {
    const [port] = await once(worker, 'message', { signal: AbortSignal.timeout(5000) });
    const binary = join(directory, 't3-persistent-reads');
    const original = join(directory, 't3').replaceAll("'", "'\\''");
    await writeFile(
      binary,
      `#!/usr/bin/env bash
case "$1:$2" in
  thread:list|thread:show|acp-mcp-call:t3_thread_read|acp-mcp-call:t3_thread_list|acp-mcp-call:list_thread_pull_requests|acp-mcp-call:t3_environment_read|acp-mcp-call:orchestrator_capabilities) ;;
  *) exec '${original}' "$@" ;;
esac
exec 3<>/dev/tcp/127.0.0.1/${port} || exit 1
printf '%s\\0' "$#" "$$" "$FACTORY_FIXTURE" "$@" >&3
while IFS= read -r -d '' channel <&3 && IFS= read -r -d '' payload <&3; do
  case "$channel" in
    stdout) printf '%s' "$payload" ;;
    stderr) printf '%s' "$payload" >&2 ;;
    exit) exit "$payload" ;;
  esac
done
echo 'Persistent T3 fixture closed before sending an exit status' >&2
exit 1
`,
      { mode: 0o700 }
    );
    return { binary, close };
  } catch (error) {
    await close();
    throw error;
  }
}
