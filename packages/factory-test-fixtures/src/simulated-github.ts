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

export function receivedWrites({ http }: GitHubTester) {
  if (!http) throw new Error('Only the HTTP driver records the requests it receives');
  return http
    .requests()
    .filter(({ method, path }) => method !== 'GET' && path !== '/graphql')
    .map(({ method, path, body }) => ({ method, path, body: JSON.parse(body) as unknown }));
}

export interface AppliedWrites {
  retargeted(pullRequest: number, base: string): void;
  stacked(stack: number, members: readonly number[]): void;
}

export function withAppliedWrites(driver: ProtocolDriver, applied: AppliedWrites): ProtocolDriver {
  return {
    name: driver.name,
    connect(simulation) {
      const stacked = (written: ReturnType<typeof simulation.createStack>) => {
        if ('value' in written)
          applied.stacked(
            written.value.number,
            written.value.pullRequests.map(({ number }) => number)
          );
        return written;
      };
      return driver.connect({
        ...simulation,
        changePullRequestBase(number, base) {
          const written = simulation.changePullRequestBase(number, base);
          if ('value' in written) applied.retargeted(number, base);
          return written;
        },
        createStack: (members) => stacked(simulation.createStack(members)),
        addPullRequestsToStack: (stack, members) =>
          stacked(simulation.addPullRequestsToStack(stack, members)),
      });
    },
  };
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
