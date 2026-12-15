import type { Intent } from '@wallpaperdb/factory-capabilities/job';
import { drivenAdapterIntegrationTests, sendTo } from '@wallpaperdb/factory-test-fixtures';
import type { Issue } from '@wallpaperdb/github-sdk';
import { type GitHubTester, httpDriver, type ScriptedFailure } from '@wallpaperdb/github-tester';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { githubIssues } from '../src/index.js';
import { intercepted, withSimulatedGitHub } from './fixtures/github-reads.js';
import { projectItem } from './fixtures/project-items.js';

const now = '2026-12-01T00:00:00Z';
const intent: Intent = {
  id: 'job',
  issue: 758,
  issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/758',
  base: 'a'.repeat(40),
  context: '',
  branch: 'factory/job-job',
  createdAt: 1,
  expectedStage: 'implementation',
};

/** Issue #757 blocks issue #758, whose pull request #765 is closed. */
async function withHandback(
  work: (fixture: {
    github: GitHubTester;
    validate: (...dependencies: string[]) => Promise<unknown>;
    verify: (...dependencies: string[]) => Promise<unknown>;
    /** Changes what GitHub reports of issue #758. */
    changed: Partial<Issue>;
  }) => Promise<void>
) {
  await withSimulatedGitHub(
    now,
    async (github) => {
      github.createIssue({ number: 757 });
      github.createIssue({ number: 758 });
      github.addBlockedBy(758, 757);
      github.addProjectItem(758);
      github.setProjectFieldValue(758, 'Status', 'Planned');
      github.createPullRequest({ number: 765, headRefName: intent.branch });
      github.closePullRequest(765);
      const changed: Partial<Issue> = {};
      const { validateDependencies, verifyHandback } = githubIssues({
        project: '/unused',
        base: intent.base,
        send: sendTo(
          intercepted(github.github, {
            issue: (number) => (number === 758 ? { fields: changed } : undefined),
          })
        ),
      });
      if (!validateDependencies || !verifyHandback) throw new Error('Missing handback contract');
      await work({
        github,
        validate: (...dependencies) =>
          Effect.runPromise(validateDependencies(intent, dependencies)),
        verify: (...dependencies) => Effect.runPromise(verifyHandback(intent, dependencies)),
        changed,
      });
    },
    httpDriver()
  );
}

it(
  'accepts a prerequisite and rejects one that leads back to the issue',
  drivenAdapterIntegrationTests,
  async () => {
    await withHandback(async ({ github, validate }) => {
      expect(await validate('757')).toBe('valid');
      github.addBlockedBy(757, 758);
      expect(await validate('757')).toBe('cycle');
    });
  }
);

it(
  'rejects a prerequisite GitHub has no issue for, also behind another prerequisite',
  drivenAdapterIntegrationTests,
  async () => {
    await withHandback(async ({ github, validate }) => {
      expect(await validate('999')).toBe('invalid');
      expect(await validate('765')).toBe('invalid');
      github.updateIssue(757, { body: 'Blocked by: #999' });
      expect(await validate('757')).toBe('invalid');
    });
  }
);

it.each([404, 410, 422])(
  'reads the blockers an issue names where GitHub answers %i for its dependencies',
  drivenAdapterIntegrationTests,
  async (status) => {
    await withHandback(async ({ github, validate, verify }) => {
      github.updateIssue(758, { body: 'Blocked by: #757' });
      github.failNextRequest(
        { kind: 'http-status', status },
        { operation: 'readIssueBlockedBy', times: 2 }
      );

      expect(await validate('757')).toBe('valid');
      expect(await verify('757')).toBe(true);
      expect(github.requests().filter(({ failure }) => failure !== null)).toHaveLength(2);
    });
  }
);

const inconclusive: readonly (readonly [string, ScriptedFailure])[] = [
  ['refuses the token', { kind: 'http-status', status: 403 }],
  ['reports a server error', { kind: 'http-status', status: 502 }],
  ['cannot be reached', { kind: 'unavailable' }],
  ['reports a secondary rate limit', { kind: 'secondary-rate-limit' }],
];

it.each(
  inconclusive.flatMap(([name, failure]) =>
    (['readIssueBlockedBy', 'selectIssuesAndPullRequests'] as const).map(
      (operation) => [name, operation, failure] as const
    )
  )
)(
  'withholds a verdict when GitHub %s for %s',
  drivenAdapterIntegrationTests,
  async (_name, operation, failure) => {
    await withHandback(async ({ github, validate, verify }) => {
      github.failNextRequest(failure, { operation });
      await expect(validate('757')).rejects.toMatchObject({ operation: 'validate-dependencies' });

      github.failNextRequest(failure, { operation });
      await expect(verify('757')).rejects.toMatchObject({
        operation: 'verify-dependency-handback',
      });
    });
  }
);

it(
  'accepts a handback of an open, planned issue that records its prerequisites and has no open pull request',
  drivenAdapterIntegrationTests,
  async () => {
    await withHandback(async ({ github, verify }) => {
      expect(await verify('757')).toBe(true);
      expect(await verify('759')).toBe(false);

      github.createPullRequest({ headRefName: 'factory/unrelated' });
      expect(await verify('757')).toBe(true);

      github.setProjectFieldValue(758, 'Status', 'In Progress');
      expect(await verify('757')).toBe(false);
      github.setProjectFieldValue(758, 'Status', 'Planned');

      github.createPullRequest({ headRefName: intent.branch });
      expect(await verify('757')).toBe(false);
    });
  }
);

it('rejects the handback of a closed issue', drivenAdapterIntegrationTests, async () => {
  await withHandback(async ({ github, verify }) => {
    github.updateIssue(758, { state: 'CLOSED' });
    expect(await verify('757')).toBe(false);
  });
});

const otherProjects = [
  { owner: 'other-owner', number: 7 },
  { owner: 'rafaeltab', number: 8 },
];

it.each(otherProjects)(
  'does not read the status an issue has on the project $owner/$number',
  drivenAdapterIntegrationTests,
  async (other) => {
    await withHandback(async ({ github, verify, changed }) => {
      const planned = await projectItem(github, { ...other, status: 'Planned' });
      changed.projectItems = [planned];
      expect(await verify('757')).toBe(false);
      changed.projectItems = [await projectItem(github, { status: 'In Progress' }), planned];
      expect(await verify('757')).toBe(false);
      const started = await projectItem(github, { ...other, status: 'In Progress' });
      changed.projectItems = [started, await projectItem(github, { status: 'Planned' })];
      expect(await verify('757')).toBe(true);
      changed.projectItems = [];
      expect(await verify('757')).toBe(false);
    });
  }
);

it(
  'withholds verification when GitHub answers with an issue of another repository',
  drivenAdapterIntegrationTests,
  async () => {
    await withHandback(async ({ verify, changed }) => {
      changed.url = 'https://github.com/other/wallpaperdb/issues/758';
      await expect(verify('757')).rejects.toMatchObject({
        operation: 'verify-dependency-handback',
      });
    });
  }
);
