import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { protocol, sendTo } from '@wallpaperdb/factory-test-fixtures';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures/tags';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { githubIssues } from '../src/index.js';
import { intercepted } from './fixtures/github-reads.js';

async function setupLandedRepository() {
  const host = await protocol();
  const git = (...args: string[]) =>
    execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const origin = join(host.directory, 'origin.git');
  git('init', '--bare', origin);
  git('-C', host.repository, 'remote', 'add', 'origin', origin);
  git('-C', host.repository, 'push', 'origin', 'HEAD:refs/heads/main');
  git('--git-dir', origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');

  const publisher = join(host.directory, 'publisher');
  git('clone', origin, publisher);
  await writeFile(join(publisher, 'landed-a.txt'), 'landed A');
  git('-C', publisher, 'add', '.');
  git(
    '-C',
    publisher,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-m',
    'landed A'
  );
  const landed = git('-C', publisher, 'rev-parse', 'HEAD');
  await writeFile(join(publisher, 'after-a.txt'), 'after A');
  git('-C', publisher, 'add', '.');
  git(
    '-C',
    publisher,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-m',
    'after A'
  );
  const newerMain = git('-C', publisher, 'rev-parse', 'HEAD');
  git('-C', publisher, 'push', 'origin', 'main');

  await host.save({
    blockers: [{ number: 573, state: 'closed' }],
    issueStates: { 573: 'CLOSED' },
    defaultBranch: { name: 'main', tip: newerMain },
    landedPrerequisites: { 573: [591] },
    mergedPrerequisites: {
      591: {
        merged: true,
        merge_commit_sha: landed,
        head: { sha: 'a'.repeat(40) },
        base: { ref: 'main', repo: { full_name: 'rafaeltab/wallpaperdb' } },
        html_url: 'https://github.com/rafaeltab/wallpaperdb/pull/591',
      },
    },
  });

  const issues = githubIssues({
    project: host.repository,
    base: host.base,
    send: sendTo(host.github.github),
  });

  return { host, git, landed, newerMain, publisher, issues };
}

it(
  'retains a valid continuation base between the landed prerequisite and current main tip',
  drivenAdapterIntegrationTests,
  async () => {
    const { host, landed, issues } = await setupLandedRepository();
    try {
      const valid = await Effect.runPromise(
        issues.inspect(580, { base: landed, prBase: 'main', continuation: true })
      );
      expect(valid).toMatchObject({
        blockersReady: true,
        prerequisite: { base: landed, prBase: 'main' },
      });
    } finally {
      await host.cleanup();
    }
  }
);

it(
  'rejects a malformed SHA continuation base as comparisonInvalid',
  drivenAdapterIntegrationTests,
  async () => {
    const { host, issues } = await setupLandedRepository();
    try {
      const invalidSha = await Effect.runPromise(
        issues.inspect(580, { base: 'not-a-sha', prBase: 'main', continuation: true })
      );
      expect(invalidSha).toMatchObject({ blockersReady: false, comparisonInvalid: true });
    } finally {
      await host.cleanup();
    }
  }
);

it(
  'rejects a mismatched continuation prBase as comparisonInvalid',
  drivenAdapterIntegrationTests,
  async () => {
    const { host, landed, issues } = await setupLandedRepository();
    try {
      const wrongPrBase = await Effect.runPromise(
        issues.inspect(580, { base: landed, prBase: 'feat/other', continuation: true })
      );
      expect(wrongPrBase).toMatchObject({ blockersReady: false, comparisonInvalid: true });
    } finally {
      await host.cleanup();
    }
  }
);

it(
  'rejects a continuation base that omits the required landed prerequisite',
  drivenAdapterIntegrationTests,
  async () => {
    const { host, issues } = await setupLandedRepository();
    try {
      const missingPrereq = await Effect.runPromise(
        issues.inspect(580, { base: host.base, prBase: 'main', continuation: true })
      );
      expect(missingPrereq).toMatchObject({ blockersReady: false, comparisonInvalid: true });
    } finally {
      await host.cleanup();
    }
  }
);

it(
  'rejects a divergent continuation commit not on the current main lineage',
  drivenAdapterIntegrationTests,
  async () => {
    const { host, git, issues } = await setupLandedRepository();
    try {
      git('-C', host.repository, 'switch', '-c', 'side', host.base);
      git(
        '-C',
        host.repository,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'side'
      );
      const sideHead = git('-C', host.repository, 'rev-parse', 'HEAD');
      const divergent = await Effect.runPromise(
        issues.inspect(580, { base: sideHead, prBase: 'main', continuation: true })
      );
      expect(divergent).toMatchObject({ blockersReady: false, comparisonInvalid: true });
    } finally {
      await host.cleanup();
    }
  }
);

it(
  'permits an omitted closed prerequisite when landed on the selected base',
  drivenAdapterIntegrationTests,
  async () => {
    const { host, newerMain, issues } = await setupLandedRepository();
    try {
      const landedOmission = await Effect.runPromise(
        issues.inspect(580, { includeCodeFromIssues: [] })
      );
      expect(landedOmission).toMatchObject({
        blockersReady: true,
        prerequisite: { base: newerMain, prBase: 'main' },
      });
    } finally {
      await host.cleanup();
    }
  }
);

it(
  'blocks omitting a closed prerequisite when landing evidence is ambiguous across multiple merged PRs',
  drivenAdapterIntegrationTests,
  async () => {
    const { host, landed, issues } = await setupLandedRepository();
    try {
      await host.save({
        blockers: [{ number: 573, state: 'closed' }],
        issueStates: { 573: 'CLOSED' },
        defaultBranch: { name: 'main', tip: landed },
        landedPrerequisites: { 573: [591, 592] },
        mergedPrerequisites: {
          591: {
            merged: true,
            merge_commit_sha: landed,
            head: { sha: 'a'.repeat(40) },
            base: { ref: 'main', repo: { full_name: 'rafaeltab/wallpaperdb' } },
            html_url: 'https://github.com/rafaeltab/wallpaperdb/pull/591',
          },
          592: {
            merged: true,
            merge_commit_sha: 'b'.repeat(40),
            head: { sha: 'a'.repeat(40) },
            base: { ref: 'main', repo: { full_name: 'rafaeltab/wallpaperdb' } },
            html_url: 'https://github.com/rafaeltab/wallpaperdb/pull/592',
          },
        },
      });
      const ambiguous = await Effect.runPromise(
        issues.inspect(580, { includeCodeFromIssues: [], explicit: true })
      );
      expect(ambiguous).toMatchObject({
        blockersReady: false,
        blockedReason: 'Mandatory prerequisite omitted from inclusion list',
      });
    } finally {
      await host.cleanup();
    }
  }
);

it(
  'blocks on a closed prerequisite whose closing pull requests GitHub lists only in part',
  drivenAdapterIntegrationTests,
  async () => {
    const { host } = await setupLandedRepository();
    let listing = false;
    const truncated = { kind: 'incomplete-read', status: 200, message: 'Too many' } as const;
    const issues = githubIssues({
      project: host.repository,
      base: host.base,
      send: sendTo(
        intercepted(host.github.github, {
          beforeSelection: ({ issues: { fields } }) => {
            listing = fields.includes('closedByPullRequestsReferences');
          },
          issue: () => (listing ? { failure: truncated } : undefined),
        })
      ),
    });
    try {
      expect(await Effect.runPromise(issues.inspect(580))).toMatchObject({ blockersReady: false });
    } finally {
      await host.cleanup();
    }
  }
);

it(
  'cannot verify a landed prerequisite while GitHub names no default branch',
  drivenAdapterIntegrationTests,
  async () => {
    const { host } = await setupLandedRepository();
    const { github } = host.github;
    const issues = githubIssues({
      project: host.repository,
      base: host.base,
      send: sendTo({
        ...github,
        async selectIssuesAndPullRequests(...request) {
          const result = await github.selectIssuesAndPullRequests(...request);
          return result.ok
            ? { ...result, value: { ...result.value, defaultBranch: null } }
            : result;
        },
      }),
    });
    try {
      await expect(Effect.runPromise(issues.inspect(580))).rejects.toMatchObject({
        operation: 'inspect-issue',
        cause: { message: 'The default branch cannot be verified' },
      });
    } finally {
      await host.cleanup();
    }
  }
);
