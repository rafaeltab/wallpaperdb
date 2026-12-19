export class UnsupportedByGitHubTester extends Error {
  readonly features: readonly string[];

  constructor(features: readonly string[]) {
    super(`The GitHub tester does not support ${features.join('; ')}.`);
    this.name = 'UnsupportedByGitHubTester';
    this.features = features;
  }
}
