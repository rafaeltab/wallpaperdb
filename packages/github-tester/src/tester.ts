import type { GitHubTester, GitHubTesterOptions } from './contract.js';
import { createSimulation } from './model/simulation.js';

export async function startGitHubTester(options: GitHubTesterOptions): Promise<GitHubTester> {
  const owner = options.owner ?? 'octocat';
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
