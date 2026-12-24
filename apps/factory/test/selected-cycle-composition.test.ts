import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';
import { startFactory } from '../src/composition/index.js';
import { fileScheduleStore } from '@wallpaperdb/factory-adapter-store';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { serviceCompositionTests } from '@wallpaperdb/factory-test-fixtures';

const prerequisite = 573;
const dependent = 581;
const observation = { timeout: 10000, interval: 30 };
const launchTimeout = 240000;
type Host = Awaited<ReturnType<typeof protocol>>;

const issue = (number: number, title: string, body: string, ready: boolean) => ({
  number,
  title,
  body,
  state: 'OPEN',
  url: `https://github.com/rafaeltab/wallpaperdb/issues/${number}`,
  author: { login: 'rafaeltab' },
  labels: ready ? [{ name: 'ready-for-agent' }] : [],
  comments: [],
});

const planning = (pr: number, head: string) => ({
  lost: false,
  prerequisiteHeads: { [pr]: head },
  planning: {
    candidates: [dependent],
    issues: [
      issue(dependent, 'Use existing verified code', 'Implement the bounded repair', true),
      issue(
        prerequisite,
        'Verified prerequisite',
        `https://github.com/rafaeltab/wallpaperdb/pull/${pr} ${head}`,
        false
      ),
    ],
  },
  planner: {
    proposal: {
      additions: [
        {
          id: 'implement-on-verified-code',
          kind: 'implement',
          issue: dependent,
          reason: 'Requires the already verified issue code',
          dependsOn: [],
          base: { kind: 'pr', issue: prerequisite, pr, head },
        },
      ],
      deferred: [],
    },
  },
});

async function composed(verify: (host: Host, state: string) => Promise<void>) {
  const host = await protocol({ origin: true, manualIssues: [prerequisite] });
  const previous = { path: process.env.PATH, fixture: process.env.FACTORY_FIXTURE };
  process.env.PATH = `${host.directory}:${previous.path}`;
  process.env.FACTORY_FIXTURE = host.configFile;
  try {
    await verify(host, join(host.directory, 'state'));
  } finally {
    process.env.PATH = previous.path;
    if (previous.fixture === undefined) delete process.env.FACTORY_FIXTURE;
    else process.env.FACTORY_FIXTURE = previous.fixture;
    await host.cleanup();
  }
}

const configuration = (host: Host, state: string) => ({
  ...host.mcpEnvironment,
  ...host.githubEnvironment,
  FACTORY_PROJECT: host.repository,
  FACTORY_T3_PROJECT_ID: 'project-id',
  FACTORY_BASE: host.base,
  FACTORY_T3_BINARY: host.binary,
  FACTORY_STATE: state,
  FACTORY_PORT: '0',
  // A leftover operator assertion is ignored rather than rejected.
  FACTORY_PREREQUISITES: JSON.stringify([{ issue: prerequisite, pr: 591, commit: host.base }]),
});

const implementerStarts = async (host: Host) =>
  (await host.calls()).filter(
    (call) => call.args[1] === 'start' && call.args.includes('--worktree')
  );

const plannerStarts = async (host: Host) =>
  (await host.calls()).filter(
    (call) =>
      call.args[1] === 'start' && call.args.some((arg: string) => arg.includes('automatic plan'))
  );

it(
  'composes capacity, explicit code inclusion, base verification and automatic implementer launch',
  { ...serviceCompositionTests, timeout: launchTimeout },
  () =>
    composed(async (host, state) => {
      // A scheduler pass takes as long as its work takes, so both waits share one deadline that
      // only a stalled Factory reaches. The rest is for closing Factory before Vitest's timeout.
      const deadline = performance.now() + launchTimeout - 15000;
      const untilStalled = () => ({ timeout: deadline - performance.now(), interval: 30 });
      await host.save({ lost: false, complete: true, base: host.base });
      let running: Awaited<ReturnType<typeof startFactory>> | undefined = await startFactory(
        configuration(host, state)
      );
      try {
        const { state: schedule } = await running.schedule();
        expect(
          await running.configure({
            revision: schedule.revision,
            paused: schedule.paused,
            concurrency: 2,
            allowance: 2,
          })
        ).toBe('saved');
        const started = await running.start(prerequisite);
        if (started.kind !== 'job') throw new Error('Prerequisite job did not start');
        const factory = running;
        // The ready pull request starts a planning cycle. Closing during that cycle would leave
        // the restarted Factory to recover it before it can plan the dependent.
        await vi.waitFor(async () => {
          const planned = await plannerStarts(host);
          const { jobs, state: current } = await factory.schedule();
          expect(jobs[0]).toMatchObject({ delivery: { stage: 'ci', ready: true } });
          expect(planned, 'Factory did not plan after publishing').not.toEqual([]);
          expect(current.cycle, 'The planning cycle never finished').toBeUndefined();
        }, untilStalled());
        const published = JSON.parse(await readFile(join(host.directory, 'pr.json'), 'utf8'));
        const pr = Number(published.url.split('/').at(-1));
        const head: string = published.headRefOid;
        await running.close();
        running = undefined;

        await host.save({ ...planning(pr, head), complete: true, base: host.base });
        running = await startFactory(configuration(host, state));
        await vi.waitFor(async () => {
          expect(await implementerStarts(host)).toHaveLength(2);
        }, untilStalled());
        const scheduled = await Effect.runPromise(fileScheduleStore(state).read());
        expect(scheduled.admissions.find(({ issue }) => issue === dependent)).toMatchObject({
          includeCodeFromIssues: [prerequisite],
          selectionBase: host.base,
          base: head,
          prBase: published.headRefName,
        });
        const prompt = JSON.parse(await readFile(`${host.directory}/planner.json`, 'utf8')).prompt;
        expect(prompt).toContain('"maximumSelections":1');
        expect(prompt).toContain('"capacity":{"concurrency":2,"admission":2,"occupied":0}');
        process.stdout.write(
          `Selected execution: ${JSON.stringify({ maximumSelections: 1, issue: dependent, includeCodeFromIssues: [prerequisite], publishedBy: started.intent.id, pr, base: head, prBase: published.headRefName })}\n`
        );
      } finally {
        await running?.close();
      }
    })
);

it(
  'keeps a dependent blocked on an open prerequisite whose ready pull request Factory did not publish',
  serviceCompositionTests,
  () =>
    composed(async (host, state) => {
      await host.save(planning(591, host.base));
      const running = await startFactory(configuration(host, state));
      try {
        await vi.waitFor(async () => {
          const calls = (await host.calls()).map(({ args }) => args.join(' '));
          expect(calls.some((call) => call.includes('"action":"settle"'))).toBe(true);
        }, observation);
        const settledReads = host.projectReads().length;
        // The sync after the settled plan sees every decision that plan led to.
        await vi.waitFor(
          () => expect(host.projectReads().length).toBeGreaterThan(settledReads),
          observation
        );
        const request = JSON.parse(
          JSON.parse(await readFile(`${host.directory}/planner.json`, 'utf8'))
            .prompt.split('Request: ')[1]
            .split('\n')[0]
        );
        expect(request).toMatchObject({ publicationSources: [], availableCode: [] });
        const scheduled = await Effect.runPromise(fileScheduleStore(state).read());
        expect(scheduled.actions ?? []).toEqual([]);
        expect(scheduled.admissions).toEqual([]);
        expect(await implementerStarts(host)).toEqual([]);
      } finally {
        await running.close();
      }
    })
);
