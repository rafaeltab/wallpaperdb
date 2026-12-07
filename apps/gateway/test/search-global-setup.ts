import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { OpenSearchContainer, type StartedOpenSearchContainer } from '@wallpaperdb/testcontainers';
import type { TestProject } from 'vitest/node';

/**
 * Own one physical server for this invocation, started on the first request from a
 * selected test; workers own their indices and clients. Tag-filtered runs that select
 * no search tests start no container.
 */
export default async function setup(project: TestProject) {
  let started: Promise<StartedOpenSearchContainer> | undefined;
  const start = () => {
    if (!started) {
      const attempt = new OpenSearchContainer('opensearchproject/opensearch:2')
        .withSecurityEnabled(false)
        .start();
      started = attempt;
      // A failed start does not stay cached; the next request from a worker retries.
      attempt.catch(() => {
        if (started === attempt) started = undefined;
      });
    }
    return started;
  };
  const server = createServer((_request, response) => {
    start().then(
      (container) => {
        response.setHeader('content-type', 'application/json');
        response.end(
          JSON.stringify({
            url: container.getHttpUrl('host'),
            username: container.getUsername(),
            password: container.getPassword(),
          })
        );
      },
      (error: unknown) => {
        response.statusCode = 500;
        response.end(error instanceof Error ? (error.stack ?? error.message) : String(error));
      }
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  project.provide('gatewaySearchServer', `http://127.0.0.1:${port}`);
  return async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    const container = await started?.catch(() => undefined);
    await container?.stop();
  };
}
