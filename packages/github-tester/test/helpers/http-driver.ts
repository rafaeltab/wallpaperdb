import {
  type GitHubTester,
  type HttpDriverOptions,
  httpDriver,
  startGitHubTester,
} from '../../src/index.js';

/** Runs work against a simulated GitHub served over HTTP at its base URL. */
export async function withHttpTester(
  run: (tester: GitHubTester, baseUrl: string) => Promise<void>,
  options: HttpDriverOptions = {}
) {
  const tester = await startGitHubTester({ driver: httpDriver(options) });
  try {
    if (!tester.http) throw new Error('The HTTP driver has no endpoint');
    await run(tester, tester.http.baseUrl);
  } finally {
    await tester.stop();
  }
}
