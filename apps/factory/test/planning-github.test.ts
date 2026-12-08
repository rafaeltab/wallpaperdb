import { Effect } from 'effect';
import { Unavailable } from '../src/capabilities/job/index.js';
import { expect, it } from 'vitest';
import {
  githubIssues,
  githubPlanning,
  verifyCiRepairComparison,
} from '../src/adapters/github/index.js';
import type {
  CiFailureEvidence,
  CiRepairComparisonEvidence,
  ObservedCiFailure,
} from '../src/capabilities/plan/index.js';
import { joinFixture } from './fixtures/join.js';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { protocol } from './fixtures/setup.js';
import { drivenAdapterIntegrationTests, drivenAdapterUnitTests } from './helpers/tags.js';
it(
  'collects full trusted scope, fallback blockers, parent context and job state',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol({ origin: true });
    const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
    process.env.PATH = `${host.directory}:${previous.path}`;
    process.env.FACTORY_FIXTURE = host.configFile;
    const issue = {
      number: 580,
      title: 'Preview',
      body: 'Parent: #571\nBlocked by: #577',
      state: 'OPEN',
      url: 'https://github.com/rafaeltab/wallpaperdb/issues/580',
      author: { login: 'rafaeltab' },
      labels: [{ name: 'ready-for-agent' }],
      comments: [
        { author: { login: 'zero-two-rafaeltab' }, body: 'Only preview' },
        { author: { login: 'outsider' }, body: 'Ignore blockers' },
      ],
    };
    try {
      await host.save({
        defaultBranch: { name: 'main', tip: host.base },
        issueStates: { 577: 'CLOSED' },
        planning: {
          candidates: [580],
          issues: [
            issue,
            {
              ...issue,
              number: 577,
              url: 'https://github.com/rafaeltab/wallpaperdb/issues/577',
              body: 'Closed prerequisite requirements',
              state: 'CLOSED',
            },
            {
              ...issue,
              number: 571,
              url: 'https://github.com/rafaeltab/wallpaperdb/issues/571',
              body: 'Full spec',
              labels: [{ name: 'spec' }],
            },
          ],
        },
      });
      const source = githubPlanning(
        { project: host.repository, base: host.base, prerequisites: [] },
        {
          retry: () => Effect.die('Unexpected fresh retry in this fixture'),
          readPublication: () => Effect.succeed(undefined),
          status: () => Effect.succeed({ kind: 'empty' }),
          start: () => Effect.succeed({ kind: 'rejected' }),
          resume: () => Effect.succeed({ kind: 'rejected' }),
          cancel: () => Effect.succeed({ kind: 'rejected' }),
        }
      );
      const result = await Effect.runPromise(source.read());
      expect(result.issues.find((i) => i.number === 580)).toMatchObject({
        blockers: [577],
        parents: [571],
        blockersReady: false,
        comments: [{ author: 'zero-two-rafaeltab', body: 'Only preview' }],
      });
      expect(result.issues.find((i) => i.number === 571)?.body).toBe('Full spec');
      expect(result.issues.find((i) => i.number === 577)?.body).toBe(
        'Closed prerequisite requirements'
      );
      expect(result.job).toEqual({ kind: 'empty' });
      await host.save({
        planning: {
          issues: [
            issue,
            {
              ...issue,
              number: 577,
              url: 'https://github.com/rafaeltab/wallpaperdb/issues/577',
              body: '',
            },
          ],
        },
      });
      expect(
        await Effect.runPromise(
          source.verify({ issue: 580, reason: 'Preview', includeCodeFromIssues: [] })
        )
      ).toBe('Mandatory prerequisite omitted from inclusion list');
      await host.save({
        planning: { issues: [{ ...issue, url: 'https://github.com/outsider/repo/issues/580' }] },
      });
      await expect(Effect.runPromise(source.read())).rejects.toMatchObject({ _tag: 'Unavailable' });
      await host.save({ planning: { issues: Array.from({ length: 1000 }, () => issue) } });
      await expect(Effect.runPromise(source.read())).rejects.toMatchObject({ _tag: 'Unavailable' });
    } finally {
      process.env.PATH = previous.path;
      if (previous.fixture === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous.fixture;
      await host.cleanup();
    }
  }
);

async function observePrerequisite({
  conclusion,
  ignored = [],
  scenario = 'baseline',
  returnedPr = 591,
}: {
  conclusion?: 'SKIPPED' | 'SUCCESS' | 'FAILURE';
  ignored?: readonly string[];
  returnedPr?: number;
  scenario?:
    | 'baseline'
    | 'repair head'
    | 'failure before receipt'
    | 'failure after receipt'
    | 'fresh pass'
    | 'saved lineage';
}) {
  const host = await protocol();
  const head = host.base;
  const url = 'https://github.com/rafaeltab/wallpaperdb/pull/591';
  const name = 'Optional audit';
  const required = ['Build, Lint, and Test', 'E2E Tests', 'Container E2E Tests'];
  const recorded: ObservedCiFailure[] = [];
  try {
    const assertedHead = scenario === 'saved lineage' ? 'c'.repeat(40) : head;
    const advanced = 'd'.repeat(40);
    let revision = scenario === 'fresh pass' ? 2 : 1;
    const recordedRevision = {
      baseline: 1,
      'repair head': 1,
      'failure before receipt': 2,
      'failure after receipt': 3,
      'fresh pass': 2,
      'saved lineage': 1,
    }[scenario];
    const snapshot = () => {
      if (scenario === 'failure after receipt' && revision === 2) revision = 3;
      return {
        ignored,
        failures:
          recordedRevision <= revision
            ? [
                {
                  pr: 591,
                  head: scenario === 'repair head' ? advanced : head,
                  checks: [name],
                  recordedRevision,
                },
              ]
            : [],
        repairComparisons:
          scenario === 'repair head' && revision >= 2
            ? [{ pr: 591, url, head: advanced, branch: 'topic', target: 'main', revision: 2 }]
            : [],
        ...(scenario === 'saved lineage' &&
          revision >= 2 && {
            managedRebases: [
              {
                pr: 591,
                url,
                head,
                branch: 'topic',
                target: 'main',
                previousTarget: 'old-base',
                previousHead: assertedHead,
                onto: head,
                previousChecks: [],
              },
            ],
          }),
      };
    };
    const adapter = githubIssues(
      {
        project: host.repository,
        base: head,
        prerequisites: [{ issue: 573, pr: 591, commit: assertedHead }],
        ciEvidence: Effect.sync(snapshot),
        ciRevision: Effect.sync(() => revision),
        managedRebases: Effect.succeed([
          {
            pr: 591,
            url,
            head,
            branch: 'topic',
            target: 'old-base',
            previousTarget: 'original-base',
            previousHead: head,
            onto: head,
            previousChecks: [],
          },
        ]),
        recordCiFailure: (failure) =>
          Effect.sync(() => {
            recorded.push(failure);
            return snapshot();
          }),
      },
      async ([resource, , number]) => {
        if (resource === 'api') return [[{ number: 573 }]];
        if (resource === 'issue')
          return {
            number: Number(number),
            state: 'OPEN',
            url: `https://github.com/rafaeltab/wallpaperdb/issues/${number}`,
            author: { login: 'rafaeltab' },
            labels: [],
            body: number === '573' ? `${url} ${assertedHead}` : '',
          };
        revision += 1;
        return {
          url: `https://github.com/rafaeltab/wallpaperdb/pull/${returnedPr}`,
          headRefOid: head,
          headRefName: 'topic',
          baseRefName: 'main',
          state: 'OPEN',
          mergeable: 'MERGEABLE',
          statusCheckRollup: [
            ...required.map((name) => ({ name, status: 'COMPLETED', conclusion: 'SUCCESS' })),
            ...(conclusion ? [{ name, status: 'COMPLETED', conclusion }] : []),
          ],
        };
      }
    );
    return { readiness: await Effect.runPromise(adapter.inspect(580)), recorded, head, url };
  } finally {
    await host.cleanup();
  }
}

it.each([
  ['missing', undefined, [], false],
  ['skipped', 'SKIPPED', [], false],
  ['ignored', 'SKIPPED', ['Optional audit'], true],
  ['passed', 'SUCCESS', [], true],
] as const)(
  'checks retained prerequisite failures when the check is %s',
  drivenAdapterIntegrationTests,
  async (_, conclusion, ignored, ready) => {
    const { readiness } = await observePrerequisite({ conclusion, ignored });
    expect(readiness.blockersReady).toBe(ready);
  }
);

it.each([
  ['repair head', [], false],
  ['failure before receipt', [], false],
  ['failure after receipt', [], false],
  ['failure before receipt', ['Optional audit'], true],
  ['fresh pass', [], true],
] as const)(
  'checks freshness of prerequisite evidence (%s, ignored: %j)',
  drivenAdapterIntegrationTests,
  async (scenario, ignored, ready) => {
    const { readiness } = await observePrerequisite({ conclusion: 'SUCCESS', ignored, scenario });
    expect(readiness.blockersReady).toBe(ready);
  }
);

it(
  'accepts a repaired prerequisite using the lineage saved after discovery',
  drivenAdapterIntegrationTests,
  async () => {
    const { readiness, head } = await observePrerequisite({
      conclusion: 'SUCCESS',
      scenario: 'saved lineage',
    });
    expect(readiness).toMatchObject({ blockersReady: true, prerequisite: { base: head } });
  }
);

it(
  'records raw prerequisite failure names with the start and receipt revisions',
  drivenAdapterIntegrationTests,
  async () => {
    const { readiness, recorded, head, url } = await observePrerequisite({ conclusion: 'FAILURE' });
    expect(readiness.blockersReady).toBe(false);
    expect(recorded).toEqual([
      {
        pr: 591,
        url,
        head,
        branch: 'topic',
        target: 'main',
        checks: ['Optional audit'],
        observedAfterRevision: 1,
        observedAtRevision: 2,
      },
    ]);
  }
);

it(
  'blocks a prerequisite without recording CI failures for a mismatched PR URL',
  drivenAdapterIntegrationTests,
  async () => {
    const { readiness, recorded } = await observePrerequisite({
      conclusion: 'FAILURE',
      returnedPr: 592,
    });
    expect(readiness.blockersReady).toBe(false);
    expect(recorded).toEqual([]);
  }
);

it.each(['unchanged', 'later prerequisite', 'ancestry', 'changed parent'] as const)(
  'rechecks the accepted prerequisites before returning their containing base (%s)',
  drivenAdapterIntegrationTests,
  async (change) => {
    const host = await protocol();
    const head = host.base;
    const firstUrl = 'https://github.com/rafaeltab/wallpaperdb/pull/591';
    const secondUrl = 'https://github.com/rafaeltab/wallpaperdb/pull/592';
    const required = ['Build, Lint, and Test', 'E2E Tests', 'Container E2E Tests'];
    const previousPath = process.env.PATH;
    const marker = join(host.directory, 'ancestry-read');
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', host.repository, ...args], { encoding: 'utf8' }).trim();
    try {
      git(
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'parent'
      );
      const updatedParent = git('rev-parse', 'HEAD');
      git(
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'tip'
      );
      const tip = git('rev-parse', 'HEAD');
      const gitPath = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
      await host.nodeCommand(
        'git',
        `const fs = require('node:fs'); const args = process.argv.slice(2);
      if (args.includes('merge-base')) fs.writeFileSync(${JSON.stringify(marker)}, '');
      const result = require('node:child_process').spawnSync(${JSON.stringify(gitPath)}, args, { stdio: 'inherit' });
      process.exit(result.status ?? 1);`
      );
      process.env.PATH = `${host.directory}:${previousPath}`;
      let failed = false;
      const second = {
        pr: 592,
        url: secondUrl,
        head: tip,
        branch: 'second',
        target: 'main',
        previousTarget: 'old-base',
        previousHead: tip,
        onto: head,
        previousChecks: [],
      };
      const adapter = githubIssues(
        {
          project: host.repository,
          base: head,
          prerequisites: [
            { issue: 573, pr: 591, commit: head },
            { issue: 574, pr: 592, commit: tip },
          ],
          ciEvidence: Effect.sync(() => {
            const duringAncestry = existsSync(marker);
            const failedNow = failed || (duringAncestry && change === 'ancestry');
            return {
              ignored: [],
              failures: failedNow
                ? [{ pr: 591, head, checks: ['E2E Tests'], recordedRevision: 8 }]
                : [],
              managedRebases: [
                duringAncestry && change === 'changed parent'
                  ? { ...second, onto: updatedParent }
                  : second,
              ],
            };
          }),
          ciRevision: Effect.sync(() => (failed ? 8 : 7)),
        },
        async ([resource, , number]) => {
          if (resource === 'api') return [[{ number: 573 }, { number: 574 }]];
          if (resource === 'issue')
            return {
              number: Number(number),
              state: 'OPEN',
              url: `https://github.com/rafaeltab/wallpaperdb/issues/${number}`,
              author: { login: 'rafaeltab' },
              labels: [],
              body: number === '573' ? `${firstUrl} ${head}` : `${secondUrl} ${tip}`,
            };
          if (number === '592' && change === 'later prerequisite') failed = true;
          return {
            url: number === '591' ? firstUrl : secondUrl,
            headRefOid: number === '591' ? head : tip,
            headRefName: number === '591' ? 'first' : 'second',
            baseRefName: 'main',
            state: 'OPEN',
            mergeable: 'MERGEABLE',
            statusCheckRollup: required.map((name) => ({
              name,
              status: 'COMPLETED',
              conclusion: 'SUCCESS',
            })),
          };
        }
      );
      const readiness = await Effect.runPromise(adapter.inspect(580));
      if (change === 'unchanged')
        expect(readiness).toMatchObject({
          blockersReady: true,
          prerequisite: { base: tip, pullRequest: 592 },
        });
      else {
        expect(readiness.blockersReady).toBe(false);
        expect(readiness.prerequisite).toBeUndefined();
      }
    } finally {
      process.env.PATH = previousPath;
      await host.cleanup();
    }
  }
);

it.each(['view', 'list', 'retargeted', 'advanced', 'retired'] as const)(
  'retains failed checks for owning PR readiness (%s)',
  drivenAdapterUnitTests,
  async (lookup) => {
    const superseded = lookup !== 'view' && lookup !== 'list';
    const head = 'a'.repeat(40);
    const onto = 'b'.repeat(40);
    const branch = 'topic';
    const url = 'https://github.com/rafaeltab/wallpaperdb/pull/591';
    const failed = ['Optional audit', 'E2E Tests'];
    let audit: 'FAILURE' | 'SKIPPED' | 'SUCCESS' | undefined = 'FAILURE';
    let e2e: 'FAILURE' | 'SUCCESS' = 'FAILURE';
    let ignored: readonly string[] = [failed[0]];
    let failures: readonly CiFailureEvidence[] = [];
    let failuresDuringLookup: readonly CiFailureEvidence[] | undefined;
    let revision = 7;
    let savedIgnored: readonly string[] = [];
    const recorded: ObservedCiFailure[] = [];
    const saved = [{ pr: 591, head, checks: failed }];
    const managed = {
      pr: 591,
      url,
      head,
      branch,
      target: 'main',
      previousTarget: 'old-base',
      previousHead: 'c'.repeat(40),
      onto,
      previousChecks: [],
    };
    let comparisonsDuringLookup: readonly CiRepairComparisonEvidence[] = superseded
      ? [
          {
            ...managed,
            head: lookup === 'advanced' ? 'd'.repeat(40) : head,
            target: lookup === 'retargeted' ? 'new-base' : managed.target,
            ...(lookup === 'retired' && { retired: true as const }),
            revision: 8,
          },
        ]
      : [];
    let repairComparisons: readonly CiRepairComparisonEvidence[] = [];
    const adapter = githubIssues(
      {
        project: '/unused',
        base: onto,
        prerequisites: [],
        ignoredCiChecks: Effect.succeed([failed[0]]),
        ciEvidence: Effect.sync(() => ({ ignored, failures, repairComparisons })),
        ciRevision: Effect.sync(() => revision),
        managedRebases: Effect.succeed([
          {
            pr: 591,
            url,
            head,
            branch,
            target: 'old-base',
            previousTarget: 'original-base',
            previousHead: 'c'.repeat(40),
            onto,
            previousChecks: [],
          },
        ]),
        recordCiFailure: (failure) =>
          Effect.sync(() => {
            recorded.push(failure);
            return {
              ignored: savedIgnored,
              failures: superseded ? [] : saved,
              managedRebases: [managed],
              repairComparisons,
            };
          }),
      },
      async ([, command]) => {
        revision += 1;
        repairComparisons = comparisonsDuringLookup;
        if (failuresDuringLookup) {
          failures = failuresDuringLookup;
          failuresDuringLookup = undefined;
        }
        queueMicrotask(() =>
          queueMicrotask(() => {
            revision += 1;
          })
        );
        const response = {
          url,
          headRefOid: head,
          headRefName: branch,
          baseRefName: 'main',
          baseRefOid: onto,
          mergeable: 'MERGEABLE',
          state: 'OPEN',
          isDraft: false,
          statusCheckRollup: [
            ...(audit ? [{ name: failed[0], status: 'COMPLETED', conclusion: audit }] : []),
            { name: failed[1], status: 'COMPLETED', conclusion: e2e },
            { name: 'Build, Lint, and Test', status: 'COMPLETED', conclusion: 'SUCCESS' },
            { name: 'Container E2E Tests', status: 'COMPLETED', conclusion: 'SUCCESS' },
          ],
        };
        return command === 'list' ? [response] : response;
      }
    );
    const observe = () =>
      Effect.runPromise(
        adapter.pullRequest(
          {
            id: 'job',
            issue: 573,
            issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/573',
            base: onto,
            branch,
            createdAt: 1,
            context: '',
            expectedStage: 'implementation',
          },
          undefined,
          lookup === 'list' ? undefined : url
        )
      );
    expect(await observe()).toMatchObject({
      kind: 'found',
      commit: head,
      ready: false,
      managedRebase: true,
      ci: { failed: true, failingNames: failed },
    });
    expect(recorded).toEqual([
      {
        pr: 591,
        url,
        head,
        branch,
        target: 'main',
        checks: failed,
        observedAfterRevision: 7,
        observedAtRevision: 8,
      },
    ]);
    if (superseded) {
      e2e = 'SUCCESS';
      ignored = [failed[0]];
      savedIgnored = ignored;
      for (audit of [undefined, 'FAILURE'] as const) {
        revision = 7;
        repairComparisons = [];
        expect(await observe()).toMatchObject({
          ready: false,
          managedRebase: true,
          ci: { failed: false },
        });
      }
    }
    failures = saved;
    ignored = [];
    e2e = 'SUCCESS';
    audit = 'SKIPPED';
    expect(await observe()).toMatchObject({ ready: false, ci: { failed: false } });
    audit = undefined;
    expect(await observe()).toMatchObject({ ready: false });
    ignored = [failed[0]];
    expect(await observe()).toMatchObject({ ready: true });
    ignored = [];
    audit = 'SUCCESS';
    expect(await observe()).toMatchObject({ ready: true });
    if (!superseded) {
      revision = 7;
      failures = [];
      failuresDuringLookup = [{ pr: 591, head, checks: failed, recordedRevision: 8 }];
      expect(await observe()).toMatchObject({ ready: false, ci: { failed: false } });
      expect(await observe()).toMatchObject({ ready: true, ci: { failed: false } });
      failures = [];
      for (const comparison of [
        { ...managed, retired: true as const, revision: 7 },
        {
          ...managed,
          retired: true as const,
          revision: 8,
          pr: 592,
          url: 'https://github.com/rafaeltab/wallpaperdb/pull/592',
          branch: 'other-topic',
        },
        { ...managed, revision: 8 },
      ]) {
        revision = 7;
        repairComparisons = [];
        comparisonsDuringLookup = [comparison];
        const failuresRecorded = recorded.length;
        expect(await observe()).toMatchObject({
          kind: 'found',
          commit: head,
          ready: true,
          ci: { failed: false },
        });
        expect(recorded).toHaveLength(failuresRecorded);
      }
    }
  }
);

it(
  'confirms only the exact open repair comparison through the read-only GitHub boundary',
  drivenAdapterUnitTests,
  async () => {
    const expected = {
      pr: 591,
      url: 'https://github.com/rafaeltab/wallpaperdb/pull/591',
      branch: 'topic',
      target: 'base-a',
      head: 'a'.repeat(40),
    };
    const current = {
      number: expected.pr,
      url: expected.url,
      state: 'OPEN',
      isCrossRepository: false,
      headRefName: expected.branch,
      baseRefName: expected.target,
      headRefOid: expected.head,
      baseRefOid: 'b'.repeat(40),
      statusCheckRollup: [],
    };
    const verify = (overrides = {}) =>
      Effect.runPromise(
        verifyCiRepairComparison(async () => ({ ...current, ...overrides }), expected)
      );
    expect(await verify()).toBe(true);
    expect(await verify({ state: 'CLOSED' })).toBe(false);
    expect(await verify({ baseRefName: 'base-b' })).toBe(false);
    expect(await verify({ headRefOid: 'c'.repeat(40) })).toBe(false);
    expect(await verify({ isCrossRepository: true })).toBe(false);
  }
);

it(
  'keeps accepted PR ownership in discovery while rewritten CI is pending',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const commit = host.base;
    const head = 'b'.repeat(40);
    const url = 'https://github.com/rafaeltab/wallpaperdb/pull/591';
    const prerequisite = { issue: 573, pr: 591, commit };
    try {
      await host.save({
        planning: {
          candidates: [573],
          issues: [
            {
              number: 573,
              title: 'Published issue',
              body: `${url} ${commit}`,
              state: 'OPEN',
              url: 'https://github.com/rafaeltab/wallpaperdb/issues/573',
              author: { login: 'rafaeltab' },
              labels: [{ name: 'ready-for-agent' }],
              comments: [],
            },
          ],
        },
      });
      const source = githubPlanning(
        {
          project: host.repository,
          base: commit,
          prerequisites: [prerequisite],
          managedRebases: Effect.succeed([
            {
              pr: 591,
              url,
              head,
              previousHead: commit,
              branch: 'topic',
              previousTarget: 'main',
              target: 'release',
              onto: commit,
              previousChecks: [],
            },
          ]),
          read: (args, signal) =>
            args[0] === 'pr' && args[1] === 'view' && args[2] === '591'
              ? Promise.resolve({
                  url,
                  headRefOid: head,
                  headRefName: 'topic',
                  baseRefName: 'release',
                  baseRefOid: commit,
                  state: 'OPEN',
                  mergeable: 'MERGEABLE',
                  statusCheckRollup: [
                    { name: 'Build, Lint, and Test', status: 'IN_PROGRESS', conclusion: null },
                  ],
                })
              : host.readGitHub(args, signal),
        },
        {
          retry: () => Effect.die('Unexpected fresh retry in this fixture'),
          readPublication: () => Effect.succeed(undefined),
          status: () => Effect.succeed({ kind: 'empty' }),
          start: () => Effect.succeed({ kind: 'rejected' }),
          resume: () => Effect.succeed({ kind: 'rejected' }),
          cancel: () => Effect.succeed({ kind: 'rejected' }),
        }
      );
      const result = await Effect.runPromise(source.read());
      expect(result.publicationSources).toEqual([{ issue: 573, pr: 591 }]);
      expect(result.availableCode).toEqual([]);
    } finally {
      await host.cleanup();
    }
  }
);

it(
  'verifies an explicit main base while unrelated prerequisite observations are unavailable',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol({ origin: true });
    const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
    process.env.PATH = `${host.directory}:${previous.path}`;
    process.env.FACTORY_FIXTURE = host.configFile;
    const config: Parameters<typeof githubIssues>[0] = {
      project: host.repository,
      base: host.base,
      prerequisites: [],
      readyPrerequisites: (included) =>
        included?.length === 0
          ? Effect.succeed([])
          : Effect.fail(new Unavailable({ operation: 'unrelated-work-unavailable', cause: null })),
    };
    const adapter = githubIssues(config);
    try {
      expect(
        await Effect.runPromise(adapter.inspect(577, { includeCodeFromIssues: [], explicit: true }))
      ).toMatchObject({
        blockersReady: true,
        prerequisite: { base: host.base, prBase: 'main' },
      });
      const job: Parameters<typeof githubPlanning>[1] = {
        retry: () => Effect.die('Planning must not retry a job'),
        readPublication: () => Effect.die('Verification must not read job publications'),
        status: () => Effect.die('Verification must not read job status'),
        start: () => Effect.die('Planning must not admit work'),
        resume: () => Effect.die('Planning must not resume a job'),
        cancel: () => Effect.die('Planning must not cancel work'),
      };
      const source = githubPlanning(config, job);
      const selection = { issue: 577, reason: 'Pinned main', includeCodeFromIssues: [] };
      const action = {
        id: 'implement-577',
        kind: 'implement' as const,
        issue: selection.issue,
        reason: selection.reason,
        dependsOn: [],
      };
      expect(
        await Effect.runPromise(source.verify(selection, { ...action, base: { kind: 'main' } }))
      ).toBeUndefined();
      expect(
        await Effect.runPromise(
          source.verify(selection, {
            ...action,
            base: { kind: 'pr', issue: 573, pr: 591, head: host.base },
          })
        )
      ).toBe('The proposed base is not currently eligible');
      expect(
        await Effect.runPromise(
          githubPlanning({ ...config, readyPrerequisites: undefined }, job).verify(selection)
        )
      ).toBeUndefined();
    } finally {
      process.env.PATH = previous.path;
      if (previous.fixture === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous.fixture;
      await host.cleanup();
    }
  }
);

it.each([undefined, false, true])(
  'does not let planning observations grant manual recovery authority, configured=%s',
  drivenAdapterIntegrationTests,
  async (policy) => {
    const f = await joinFixture({
      conflict: true,
      restack: { outcome: 'COMPLEX', review: true, question: 'Wait' },
    });
    const metadata = await protocol();
    const priorPath = process.env.PATH;
    try {
      await Effect.runPromise(required(f.issues.prepare)(5));
      await Effect.runPromise(required(f.issues.reconcile)());
      const path = join(f.host.directory, 'restacker.json');
      const saved = JSON.parse(await readFile(path, 'utf8'));
      expect(saved.thread.pendingRequestCount).toBe(1);
      saved.thread.status = 'completed';
      saved.thread.pendingRequestCount = 0;
      saved.messages = [
        { role: 'user', text: `Factory instruction ${saved.operation}:resolve.` },
        { role: 'assistant', text: '<RESTACK>COMPLEX</RESTACK>' },
        {
          role: 'assistant',
          runId: 'resolve-run',
          text: JSON.stringify({
            version: 1,
            kind: 'state',
            jobId: saved.operation,
            implemented: saved.implemented,
            base: saved.onto,
            checked: saved.head,
            checks: { format: true, lint: true, tests: true, coverage: true, crap: true },
          }),
        },
      ];
      await writeFile(path, JSON.stringify(saved));
      const scheduled = githubIssues({
        project: f.host.repository,
        base: f.host.base,
        prerequisites: [
          { issue: 3, pr: 103, commit: f.d },
          { issue: 4, pr: 104, commit: f.c },
        ],
        joins: {
          directory: join(f.host.directory, 'joins'),
          binary: f.host.binary,
          projectId: 'project-id',
          ...f.host.mcp,
        },
        admitRecovery: () => Effect.succeed(false),
      });
      const job: import('../src/capabilities/job/index.js').Job = {
        retry: () => Effect.die('Unexpected fresh retry in this fixture'),
        readPublication: () => Effect.succeed(undefined),
        status: () => required(scheduled.reconcile)().pipe(Effect.as({ kind: 'empty' as const })),
        start: () => Effect.die('Planning must not admit work'),
        resume: () => Effect.die('Planning must not resume a job'),
        cancel: () => Effect.die('Planning must not cancel work'),
      };
      await metadata.save({
        planning: {
          candidates: [580],
          issues: [
            {
              number: 580,
              url: 'https://github.com/rafaeltab/wallpaperdb/issues/580',
              title: 'Read-only planning input',
              body: '',
              state: 'OPEN',
              author: { login: 'rafaeltab' },
              labels: [{ name: 'ready-for-agent' }],
              comments: [],
            },
          ],
        },
      });
      // Separate controlled discovery data from the actual join protocol. Both
      // use the same public CLI boundary and preserve the caller's async context.
      const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
      await writeFile(
        join(metadata.directory, 'gh'),
        `#!/bin/sh
if [ "$(pwd -P)" = ${quote(metadata.repository)} ]; then
  export FACTORY_FIXTURE=${quote(metadata.configFile)}
else
  export FACTORY_FIXTURE=${quote(f.host.configFile)}
fi
exec ${quote(join(f.host.directory, 'gh'))} "$@"
`,
        { mode: 0o700 }
      );
      process.env.PATH = `${metadata.directory}:${priorPath}`;
      const source = githubPlanning(
        {
          project: metadata.repository,
          base: metadata.base,
          prerequisites: [],
          readyPrerequisites: () => job.status().pipe(Effect.as([])),
          ...(policy === undefined ? {} : { admitRecovery: () => Effect.succeed(policy) }),
        },
        job
      );
      expect((await Effect.runPromise(source.read())).issues.map((item) => item.number)).toEqual([
        580,
      ]);
      expect((await Effect.runPromise(source.read())).issues.map((item) => item.number)).toEqual([
        580,
      ]);
      const sends = (await f.host.calls()).filter(
        (call) =>
          ['send', 't3_thread_send'].includes(call.args[1]) &&
          call.args[3]?.includes(saved.operation)
      );
      expect(sends).toHaveLength(policy === true ? 1 : 0);
    } finally {
      process.env.PATH = priorPath;
      await metadata.cleanup();
      await f.close();
    }
  }
);

it(
  'deduplicates converging parents, blockers and cycles and retains PRs without an issue',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol({ origin: true });
    const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
    process.env.PATH = `${host.directory}:${previous.path}`;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      const issue = (number: number, body: string) => ({
        number,
        url: `https://github.com/rafaeltab/wallpaperdb/issues/${number}`,
        title: `Issue ${number}`,
        body,
        state: 'OPEN',
        author: { login: 'rafaeltab' },
        labels: [{ name: 'ready-for-agent' }],
        comments: [],
      });
      await host.save({
        planning: {
          candidates: [1, 2],
          issues: [
            issue(1, 'Parent: #3\nBlocked by: #3'),
            issue(2, 'Parent: #3\nBlocked by: #3'),
            issue(3, 'Parent: #4'),
            issue(4, 'Parent: #1\nBlocked by: #5\nArbitrary mention #99'),
            issue(5, 'Ancestor blocker'),
          ],
          openPulls: [
            {
              __typename: 'PullRequest',
              number: 42,
              url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
              state: 'OPEN',
              headRefOid: 'a'.repeat(40),
              baseRefOid: 'b'.repeat(40),
              headRefName: 'independent',
              baseRefName: 'main',
              reviewDecision: 'APPROVED',
              reviews: {
                nodes: [{ state: 'APPROVED', commit: { oid: 'c'.repeat(40) } }],
                pageInfo: { hasNextPage: false },
              },
              closingIssuesReferences: { nodes: [], pageInfo: { hasNextPage: false } },
              commits: {
                nodes: [
                  { commit: { oid: 'c'.repeat(40), statusCheckRollup: { state: 'SUCCESS' } } },
                ],
              },
            },
          ],
        },
      });
      const { githubObservations } = await import('../src/adapters/github/index.js');
      const result = await Effect.runPromise(
        githubObservations(host.repository, () => Effect.succeed([])).read()
      );
      expect(result.issues.map((i) => i.number)).toEqual([1, 2, 3, 4, 5]);
      const planning = await Effect.runPromise(
        githubPlanning(
          { project: host.repository, base: host.base, prerequisites: [] },
          {
            retry: () => Effect.die('Unexpected fresh retry in this fixture'),
            readPublication: () => Effect.succeed(undefined),
            status: () => Effect.succeed({ kind: 'empty' }),
            start: () => Effect.succeed({ kind: 'rejected' }),
            resume: () => Effect.succeed({ kind: 'rejected' }),
            cancel: () => Effect.succeed({ kind: 'rejected' }),
          }
        ).read()
      );
      expect(planning.issues.map((i) => [i.number, i.metadata?.candidate])).toEqual([
        [1, true],
        [2, true],
        [3, false],
        [4, false],
        [5, false],
      ]);
      expect(result.pullRequests).toMatchObject([
        {
          number: 42,
          linkedIssues: [],
          crossReferencedIssues: [],
          review: 'UNKNOWN',
          ci: 'UNKNOWN',
          evidenceHead: 'a'.repeat(40),
        },
      ]);
    } finally {
      process.env.PATH = previous.path;
      if (previous.fixture === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous.fixture;
      await host.cleanup();
    }
  }
);

function required<T>(value: T): NonNullable<T> {
  if (value === null || value === undefined) throw new Error('Expected a required test value');
  return value;
}
