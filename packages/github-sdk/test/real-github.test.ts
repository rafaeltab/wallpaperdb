import { describe, expect, it } from 'vitest';
import { gitHubAt } from './helpers/github-stub.js';
import { functionalDetailTests } from './helpers/tags.js';

describe('real github', functionalDetailTests, () => {
  it('cannot reach the real GitHub from a test', async () => {
    const result = await gitHubAt('https://api.github.com').readRateLimit();

    expect(result).toMatchObject({
      ok: false,
      failure: {
        kind: 'unavailable',
        message: 'A test tried to reach api.github.com. Tests reach only the loopback interface.',
      },
    });
  });
});
