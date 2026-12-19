import {
  httpDriver,
  startGitHubTester,
  type GitHubTester,
  type ProtocolDriver,
} from '@wallpaperdb/github-tester';

/** The quota the controlled `gh` protocol reports with each of its own answers. */
const generousQuota = { limit: 1_000_000, remaining: 999_999 };

export async function simulatedGitHub(
  options: { driver?: ProtocolDriver; now?: number } = {}
): Promise<GitHubTester> {
  const github = await startGitHubTester({
    driver: options.driver ?? httpDriver(),
    owner: 'rafaeltab',
    repository: 'wallpaperdb',
    project: { owner: 'rafaeltab', number: 7 },
    now: new Date(options.now ?? Date.now()).toISOString(),
  });
  for (const resource of ['core', 'graphql', 'search']) github.setQuota(resource, generousQuota);
  return github;
}
