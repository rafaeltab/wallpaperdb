import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures/tags';
import { githubIssues } from '../src/index.js';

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

  return { host, git, landed, newerMain, publisher };
}

it(
  'verifies candidate continuation bases against the certified prerequisite lineage',
  drivenAdapterIntegrationTests,
  async () => {
    const { host, git, landed, newerMain } = await setupLandedRepository();
    try {
      await host.save({
        blockers: [{ number: 573, state: 'closed' }],
        issueStates: { 573: 'CLOSED' },
        defaultBranch: { name: 'main', tip: newerMain },
        landedPrerequisites: { 573: [591] },
        mergedPrerequisites: {
          591: {
            merged: true,
            merge_commit_sha: landed,
            head: { sha: landed },
            base: { ref: 'main', repo: { full_name: 'rafaeltab/wallpaperdb' } },
            html_url: 'https://github.com/rafaeltab/wallpaperdb/pull/591',
          },
        },
      });
      const issues = githubIssues({
        project: host.repository,
        base: host.base,
        prerequisites: [],
        read: host.readGitHub,
      });

      // Valid candidate base between landed prerequisite and current main tip is retained.
      const valid = await Effect.runPromise(
        issues.inspect(580, { base: landed, prBase: 'main', continuation: true })
      );
      expect(valid).toMatchObject({
        blockersReady: true,
        prerequisite: { base: landed, prBase: 'main' },
      });

      // Malformed SHA candidate is rejected as comparisonInvalid.
      const invalidSha = await Effect.runPromise(
        issues.inspect(580, { base: 'not-a-sha', prBase: 'main', continuation: true })
      );
      expect(invalidSha).toMatchObject({ blockersReady: false, comparisonInvalid: true });

      // Mismatched prBase is rejected as comparisonInvalid.
      const wrongPrBase = await Effect.runPromise(
        issues.inspect(580, { base: landed, prBase: 'feat/other', continuation: true })
      );
      expect(wrongPrBase).toMatchObject({ blockersReady: false, comparisonInvalid: true });

      // Candidate that omits the required landed prerequisite is rejected.
      const missingPrereq = await Effect.runPromise(
        issues.inspect(580, { base: host.base, prBase: 'main', continuation: true })
      );
      expect(missingPrereq).toMatchObject({ blockersReady: false, comparisonInvalid: true });

      // Divergent commit not on current main lineage is rejected.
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
  'permits an omitted closed prerequisite when landed on the selected base and blocks unlanded omissions',
  drivenAdapterIntegrationTests,
  async () => {
    const { host, landed, newerMain } = await setupLandedRepository();
    try {
      await host.save({
        blockers: [{ number: 573, state: 'closed' }],
        issueStates: { 573: 'CLOSED' },
        defaultBranch: { name: 'main', tip: newerMain },
        landedPrerequisites: { 573: [591] },
        mergedPrerequisites: {
          591: {
            merged: true,
            merge_commit_sha: landed,
            head: { sha: landed },
            base: { ref: 'main', repo: { full_name: 'rafaeltab/wallpaperdb' } },
            html_url: 'https://github.com/rafaeltab/wallpaperdb/pull/591',
          },
        },
      });
      const issues = githubIssues({
        project: host.repository,
        base: host.base,
        prerequisites: [],
        read: host.readGitHub,
      });

      // Omitted closed prerequisite already landed on origin/main is allowed.
      const landedOmission = await Effect.runPromise(
        issues.inspect(580, { includeCodeFromIssues: [] })
      );
      expect(landedOmission).toMatchObject({
        blockersReady: true,
        prerequisite: { base: newerMain, prBase: 'main' },
      });

      // When the closed blocker has multiple merged closing PRs (ambiguous landing), omission is blocked.
      await host.save({
        blockers: [{ number: 573, state: 'closed' }],
        issueStates: { 573: 'CLOSED' },
        defaultBranch: { name: 'main', tip: landed },
        landedPrerequisites: { 573: [591, 592] },
        mergedPrerequisites: {
          591: {
            merged: true,
            merge_commit_sha: landed,
            head: { sha: landed },
            base: { ref: 'main', repo: { full_name: 'rafaeltab/wallpaperdb' } },
            html_url: 'https://github.com/rafaeltab/wallpaperdb/pull/591',
          },
          592: {
            merged: true,
            merge_commit_sha: landed,
            head: { sha: landed },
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
