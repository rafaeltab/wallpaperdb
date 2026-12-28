import { inject } from 'vitest';

declare module 'vitest' {
  export interface ProvidedContext {
    gatewaySharedServers: string;
  }
}

/**
 * Hook budget for suites that connect first, because the first connection in a run
 * pulls and starts the server. Connecting gives up shortly before the hook does.
 */
export const sharedServerSetupTimeout = 600_000;
const connectDeadline = sharedServerSetupTimeout - 10_000;

/** Polls a server that the whole invocation shares until it is ready; the first request starts it. */
export async function connectSharedServer<T>(path: string): Promise<T> {
  const deadline = Date.now() + connectDeadline;
  for (;;) {
    if (Date.now() > deadline)
      throw new Error(`${path} was not ready within ${connectDeadline} ms`);
    const response = await fetch(`${inject('gatewaySharedServers')}${path}`);
    const body = await response.text();
    if (response.status === 202) continue;
    if (!response.ok) throw new Error(`${path} is unavailable: ${body}`);
    return JSON.parse(body) as T;
  }
}

/** The URL of a new, empty database on the shared PostgreSQL server. */
export async function createDatabase(): Promise<string> {
  const name = `owner_${crypto.randomUUID().replaceAll('-', '')}`;
  return (await connectSharedServer<{ url: string }>(`/postgres?name=${name}`)).url;
}
