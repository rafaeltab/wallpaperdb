import { execFile } from 'node:child_process';
import { mkdir, open, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { githubClient } from '@wallpaperdb/factory-adapter-github';
import { initializeState } from '@wallpaperdb/factory-platform';
// classification/uncertain: driven-adapter/integration — every test here tests the fake gh/t3 CLI protocol fixture itself rather than a driven adapter; no glossary scope fits fixture self-tests.
import {
  drivenAdapterIntegrationTests,
  protocol,
  runProtocol,
  sqliteProcessPath,
} from '@wallpaperdb/factory-test-fixtures';

const run = promisify(execFile);

// The request fails either way, so only the guard can fail this test.
it.fails('fails a test that reaches the real GitHub', drivenAdapterIntegrationTests, async () => {
  const github = githubClient(
    { baseUrl: 'https://api.github.com', token: 'unused' },
    { owner: 'octo-org', repository: 'demo', project: { owner: 'octo-org', number: 1 } }
  );
  expect(await github.readRateLimit()).toMatchObject({ ok: false });
});

async function recordedSources(directory: string) {
  const files = (await readdir(directory)).filter((name) => name.endsWith('.json'));
  const reports = await Promise.all(
    files.map(async (name) => {
      const report: { result: { url: string }[] } = JSON.parse(
        await readFile(join(directory, name), 'utf8')
      );
      return report.result.map((entry) => entry.url);
    })
  );
  return reports.flat();
}

it.each([
  {
    file: 'planner.json',
    state: { requestId: 'earlier' },
    args: ['thread', 'start', 'project-id', 'Request: {"requestId":"later"}\n'],
  },
  {
    file: 'restacker.json',
    state: { messages: [], thread: { threadId: 'restacker', runCount: 1 } },
    args: [
      'thread',
      'send',
      'restacker',
      'Restack reconciliation operation:1. Factory instruction operation:resolve.',
    ],
  },
])(
  'gives a concurrent reader the complete earlier $file while the T3 fixture publishes a later one',
  drivenAdapterIntegrationTests,
  async ({ file, state, args }) => {
    const host = await protocol();
    try {
      await host.save({ planner: {}, restack: { outcome: 'SIMPLE' } });
      const path = join(host.directory, file);
      const earlier = JSON.stringify({
        ...state,
        ...('thread' in state && {
          thread: { ...state.thread, worktreePath: host.repository },
        }),
      });
      await writeFile(path, earlier);
      const reader = await open(path);
      try {
        await run(host.binary, args, { env: { ...process.env, FACTORY_FIXTURE: host.configFile } });
        expect(await reader.readFile('utf8')).toBe(earlier);
      } finally {
        await reader.close();
      }
      expect(await readFile(path, 'utf8')).not.toBe(earlier);
    } finally {
      await host.cleanup();
    }
  }
);

it(
  'reads a planner prompt that reaches the T3 fixture after it started',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    try {
      await host.save({ planner: {} });
      const prompt = 'Request: {"requestId":"late"}\n';
      const launch = run(host.binary, ['thread', 'start', 'project-id', '-'], {
        env: { ...process.env, FACTORY_FIXTURE: host.configFile },
      });
      const writeLate = async () => {
        // The fixture records its call just before it reads the prompt.
        await vi.waitFor(async () => expect(await host.calls()).toHaveLength(1), 10000);
        // biome-ignore lint/plugin/noTestSetTimeout: deliberate latency, so the fixture reads before the prompt arrives
        await delay(250);
        launch.child.stdin?.end(prompt);
      };
      await Promise.all([launch, writeLate()]);
      expect(
        JSON.parse(await readFile(join(host.directory, 'planner.json'), 'utf8'))
      ).toMatchObject({ requestId: 'late', prompt });
    } finally {
      await host.cleanup();
    }
  }
);

it(
  'keeps controlled CLI fixtures out of coverage collection',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const collector = join(host.directory, 'production-coverage');
    const inherited = process.env.NODE_V8_COVERAGE;
    try {
      await mkdir(collector);
      const env = { ...process.env, FACTORY_FIXTURE: host.configFile, NODE_V8_COVERAGE: collector };
      const gh = await run(join(host.directory, 'gh'), ['issue', 'view', '5'], { env });
      expect(JSON.parse(gh.stdout)).toMatchObject({ number: 5, state: 'OPEN' });
      const t3 = await run(host.binary, ['--help'], { env });
      expect(t3.stdout).toContain('--worktree');
      expect(await readdir(collector)).toEqual([]);
      expect(process.env.NODE_V8_COVERAGE).toBe(inherited);
      const inspectCoverage = await host.nodeCommand(
        'inspect-coverage',
        "console.log(process.env.NODE_V8_COVERAGE ?? 'unset')"
      );
      expect((await run(inspectCoverage, [], { env })).stdout.trim()).toBe('unset');
      const interrupted = await host.nodeCommand(
        'interrupted',
        `const coverage = process.env.NODE_V8_COVERAGE;
if (coverage) require('node:fs').writeFileSync(require('node:path').join(coverage, 'coverage-interrupted.json'), '');
process.kill(process.pid, 'SIGKILL');`
      );
      await expect(run(interrupted, [], { env })).rejects.toMatchObject({ signal: 'SIGKILL' });
      expect(await readdir(collector)).toEqual([]);
    } finally {
      await host.cleanup();
    }
  }
);

it(
  'preserves literal command paths and arguments through the fixture launcher',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    try {
      const command = await host.nodeCommand(
        "quoted ' command",
        'console.log(JSON.stringify(process.argv.slice(2)))'
      );
      const args = ['two words', '$not-expanded', "it's literal"];
      const result = await run(command, args);
      expect(JSON.parse(result.stdout)).toEqual(args);
    } finally {
      await host.cleanup();
    }
  }
);

it(
  'lists and shows only published parallel T3 thread records',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const env = { ...process.env, FACTORY_FIXTURE: host.configFile };
    const list = ['thread', 'list', '--json'];
    try {
      await host.save({ parallel: true });
      const resource = { threadId: 'owner', latestRunId: 'run-1', status: 'running' };
      const path = join(host.directory, 'resource-owner.json');
      await writeFile(path, JSON.stringify(resource));
      await writeFile(`${path}.123.next`, '{"threadId":');
      await writeFile(
        `${path}.pending-observation`,
        JSON.stringify({ ...resource, latestRunId: 'run-2' })
      );

      expect(JSON.parse((await run(host.binary, list, { env })).stdout)).toEqual([resource]);
      const show = await run(host.binary, ['thread', 'show', resource.threadId, '--json'], { env });
      expect(JSON.parse(show.stdout)).toMatchObject({ thread: resource });

      await writeFile(join(host.directory, 'resource-invalid.json'), '{"threadId":');
      await expect(run(host.binary, list, { env })).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining('SyntaxError'),
      });
    } finally {
      await host.cleanup();
    }
  }
);

it(
  'preserves CLI output, exit status and cancellation for persistent T3 reads',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol({ persistentT3Reads: true });
    const env = { ...process.env, FACTORY_FIXTURE: host.configFile };
    const original = join(host.directory, 't3');
    try {
      const args = ['thread', 'show', "literal '$text\n二", '--messages', '1000', '--json'];
      expect(await run(host.binary, args, { env })).toEqual(await run(original, args, { env }));
      expect((await host.calls()).map((call) => call.args)).toEqual([args, args]);

      const invalid = ['acp-mcp-call', 't3_thread_read', '{'];
      for (const binary of [original, host.binary]) {
        await expect(run(binary, invalid, { env })).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringContaining('SyntaxError'),
          stdout: '',
        });
      }

      await host.save({ delayObserve: true });
      const controller = new AbortController();
      const observing = run(host.binary, ['thread', 'list', '--json'], {
        env,
        signal: controller.signal,
      });
      const outcome = observing.catch((error: unknown) => error);
      try {
        await vi.waitFor(async () =>
          expect(await readFile(join(host.directory, 'observing.pid'), 'utf8')).toBe(
            String(observing.child.pid)
          )
        );
      } finally {
        controller.abort();
        expect(await outcome).toMatchObject({ name: 'AbortError' });
      }
    } finally {
      await host.cleanup();
    }
  }
);

it.each([undefined, ''])(
  'does not enable caller-disabled fixture coverage, value=%s',
  drivenAdapterIntegrationTests,
  async (value) => {
    const host = await protocol();
    try {
      const command = await host.nodeCommand(
        'uncovered',
        "console.log(process.env.NODE_V8_COVERAGE ?? 'unset')"
      );
      const result = await run(command, [], { env: { ...process.env, NODE_V8_COVERAGE: value } });
      expect(result.stdout.trim()).toBe(value ?? 'unset');
    } finally {
      await host.cleanup();
    }
  }
);

it(
  'retains normal coverage collection for a production-code child',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const collector = join(host.directory, 'production-coverage');
    try {
      initializeState(host.directory);
      await mkdir(collector);
      const child = await run(process.execPath, [sqliteProcessPath, host.directory, 'read'], {
        env: { ...process.env, NODE_V8_COVERAGE: collector },
      });
      expect(child.stdout.trim()).toBe('read complete');
      const sources = (await recordedSources(collector))
        .filter((url) => url.startsWith('file:'))
        .map((url) => fileURLToPath(url));
      expect(sources).toContain(
        fileURLToPath(new URL('./durable.js', import.meta.resolve('@wallpaperdb/factory-platform')))
      );
    } finally {
      await host.cleanup();
    }
  }
);

it(
  'keeps an in-process hold until release while the test clock moves forward',
  drivenAdapterIntegrationTests,
  async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const host = await protocol();
    try {
      await host.save({ holds: ['boundary'] });
      const errors: string[] = [];
      let settled = false;
      const holding = runProtocol(
        { FACTORY_FIXTURE: host.configFile },
        [process.execPath, 'gh', 'hold', 'boundary'],
        { log: () => undefined, error: (text) => errors.push(text) }
      ).then(
        (code) => ({ code, errors }),
        (error: unknown) => ({ error })
      );
      void holding.finally(() => {
        settled = true;
      });
      await vi.waitFor(async () =>
        expect(await readFile(join(host.directory, 'held-boundary'), 'utf8')).toBe('boundary')
      );
      vi.setSystemTime(Date.now() + 60 * 60_000);
      // biome-ignore lint/plugin/noTestSetTimeout: lets the hold poll its deadline several times after the test clock moved
      await delay(200);
      expect(settled).toBe(false);
      await writeFile(join(host.directory, 'release-boundary'), 'continue');
      expect(await holding).toEqual({ code: 0, errors: [] });
    } finally {
      vi.useRealTimers();
      await host.cleanup();
    }
  }
);
