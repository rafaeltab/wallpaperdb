import type { GitHubTester, GitHubTesterOptions } from './contract.js';
import { createSimulation } from './simulation.js';

/** Starts a simulated GitHub and connects the selected driver to it. */
export async function startGitHubTester(options: GitHubTesterOptions): Promise<GitHubTester> {
  const owner = options.owner ?? 'octo-org';
  const simulation = createSimulation(
    {
      owner,
      repository: options.repository ?? 'demo',
      project: options.project ?? { owner, number: 1 },
      token: options.token ?? 'github-tester-token',
    },
    options.now ?? '2026-01-01T00:00:00.000Z'
  );
  const connection = await options.driver.connect(simulation.protocol);
  return {
    ...simulation.dsl,
    driver: options.driver.name,
    github: connection.github,
    http: connection.http,
    async stop() {
      await connection.close();
      simulation.verifySupported();
    },
  };
}
