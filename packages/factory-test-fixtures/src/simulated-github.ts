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
  github.updateProject({ title: 'WallpaperDB' });
  return github;
}

type GitHub = GitHubTester['github'];

/** Sends each call to this GitHub at once, without a budget. */
export function sendTo(github: GitHub) {
  return <Name extends keyof GitHub, Result>(
    name: Name,
    call: (operation: GitHub[Name], options: { readonly signal?: AbortSignal }) => Promise<Result>,
    { signal }: { readonly signal?: AbortSignal } = {}
  ): Promise<Result> => call(github[name], { signal });
}

/** Charges the read of a small Project as GitHub charges that of a large one. */
export function withProjectReadCost(driver: ProtocolDriver, cost: number): ProtocolDriver {
  return {
    name: driver.name,
    connect: (simulation) =>
      driver.connect({
        ...simulation,
        receive: (operation, usual) =>
          simulation.receive(operation, operation === 'readProjectIndex' ? cost : usual),
      }),
  };
}
