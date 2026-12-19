import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileMcpAuthorization } from '@wallpaperdb/factory-platform';
import { type GitHubTester, httpDriver, type ProtocolDriver } from '@wallpaperdb/github-tester';
import { type ChangeScript, describedGitHub } from './described-github.js';
import { runProtocol } from './protocol.js';
import { stripTypeScriptTypes } from 'node:module';
import { observedProtocol } from './observed-protocol.js';
import { persistentT3Reads } from './persistent-protocol.js';
import { simulatedGitHub, withAppliedWrites, withProjectReadCost } from './simulated-github.js';

interface TraceFiles {
  readFile(path: string, encoding: 'utf8'): Promise<string>;
}

async function readTrace(path: string, files: TraceFiles) {
  for (let attempt = 1; ; attempt++) {
    const lines = (await files.readFile(path, 'utf8')).split('\n');
    const incomplete = lines.pop();
    const records = lines.filter(Boolean).map((line) => JSON.parse(line));
    if (!incomplete) return records;
    if (attempt === 50) throw new SyntaxError(`Incomplete trace record in ${path}`);
    // biome-ignore lint/plugin/noTestSetTimeout: bounded retry polling for concurrent trace-file writes while fake timers may be active
    await delay(10);
  }
}

export async function protocol(
  options: {
    origin?: boolean;
    persistentT3Reads?: boolean;
    traceFiles?: TraceFiles;
    /** Issues the controlled WallpaperDB Project sync reports as ready, so they can be started. */
    manualIssues?: readonly number[];
    github?: { driver?: ProtocolDriver; now?: number; projectReadCost?: number };
  } = {}
) {
  const traceFiles = options.traceFiles ?? { readFile };
  const directory = await mkdtemp(join(tmpdir(), 'factory-protocol-'));
  const repository = join(directory, 'repo');
  execFileSync('git', ['init', '--initial-branch=main', repository]);
  execFileSync('git', [
    '-C',
    repository,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '--allow-empty',
    '-m',
    'base',
  ]);
  const base = execFileSync('git', ['-C', repository, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  if (options.origin)
    execFileSync('git', ['-C', repository, 'remote', 'add', 'origin', repository]);
  const configFile = join(directory, 'config.json');
  const authorizationFile = join(directory, 'mcp-authorization');
  await writeFile(authorizationFile, 'Bearer controlled-fixture', { mode: 0o600 });
  await writeFile(join(directory, 'github-requests.jsonl'), '');
  await writeFile(join(directory, 'calls.jsonl'), '');
  const askScript = async (
    args: string[],
    signal: AbortSignal | undefined,
    environment: NodeJS.ProcessEnv
  ): Promise<unknown> => {
    signal?.throwIfAborted();
    const output: string[] = [];
    const errors: string[] = [];
    const code = await runProtocol(
      { FACTORY_FIXTURE: configFile, ...environment },
      [process.execPath, 'gh', ...args],
      { log: (text: string) => output.push(text), error: (text: string) => errors.push(text) },
      signal
    );
    signal?.throwIfAborted();
    if (code !== 0)
      throw new Error(`Controlled GitHub protocol exited ${code}: ${errors.join('\n')}`);
    return JSON.parse(output.join('\n'));
  };
  const { projectReadCost, now } = options.github ?? {};
  const driver =
    options.github?.driver ??
    withAppliedWrites(
      httpDriver({ beforeAnswer: (request, gone) => script.beforeAnswer(request, gone) }),
      {
        retargeted: (...write) => script.applied.retargeted(...write),
        stacked: (...write) => script.applied.stacked(...write),
      }
    );
  const github: GitHubTester = await simulatedGitHub({
    now,
    driver: projectReadCost ? withProjectReadCost(driver, projectReadCost) : driver,
  });
  const changeScript: ChangeScript = (change) => {
    const live = join(directory, 'join-live.json');
    const state = existsSync(live)
      ? JSON.parse(readFileSync(live, 'utf8'))
      : JSON.parse(readFileSync(configFile, 'utf8')).join;
    if (!state) return;
    change(state);
    writeFileSync(`${live}.written`, JSON.stringify(state));
    renameSync(`${live}.written`, live);
  };
  const script = describedGitHub(
    github,
    // The test's record of calls holds only what the code under test asked.
    (args, signal) => askScript(args, signal, { FACTORY_WS_FIXTURE: '1' }),
    changeScript,
    base
  );
  const config = {
    directory,
    repository,
    githubToken: github.http?.token,
    lost: true,
    ...(options.manualIssues ? { manualIssues: options.manualIssues } : {}),
    githubQuotaReset: Math.ceil(Date.now() / 1000) + 3600,
  };
  await writeFile(configFile, JSON.stringify(config));
  const commands = join(directory, 'commands');
  await mkdir(commands);
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  // These controlled CLI fixtures simulate external programs. Keep coverage
  // collection on the application subprocesses.
  const nodeCommand = async (
    name: string,
    source: string,
    options: { path?: string; module?: boolean } = {}
  ) => {
    const script = join(commands, `${name}.${options.module ? 'mjs' : 'cjs'}`);
    const executable = options.path ?? join(directory, name);
    await writeFile(script, source);
    await mkdir(dirname(executable), { recursive: true });
    await writeFile(
      executable,
      `#!/bin/sh\nif [ -n "\${NODE_V8_COVERAGE:-}" ]; then\n  unset NODE_V8_COVERAGE\nfi\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`
    );
    await chmod(executable, 0o700);
    return executable;
  };
  const protocolUrl = new URL(
    import.meta.url.endsWith('.ts') ? './protocol.ts' : './protocol.js',
    import.meta.url
  );
  const rawSource = await readFile(protocolUrl, 'utf8');
  const source = import.meta.url.endsWith('.ts') ? stripTypeScriptTypes(rawSource) : rawSource;
  for (const name of ['gh', 't3']) {
    await nodeCommand(name, source, { module: true });
  }
  const observations = await observedProtocol(directory, configFile);
  const persistent = options.persistentT3Reads
    ? await persistentT3Reads(directory, join(commands, 't3.mjs')).catch(async (error) => {
        await Promise.all([observations.close(), github.stop()]);
        await rm(directory, { recursive: true, force: true });
        throw error;
      })
    : undefined;
  return {
    directory,
    repository,
    base,
    configFile,
    config,
    nodeCommand,
    binary: persistent?.binary ?? join(directory, 't3'),
    readGitHub: (args: string[], signal?: AbortSignal) => askScript(args, signal, {}),
    authorizationFile,
    mcp: {
      mcpEndpoint: 'http://controlled.invalid/mcp',
      mcpAuthorization: fileMcpAuthorization(authorizationFile),
    },
    github,
    projectReads: () =>
      github.requests().filter(({ operation }) => operation === 'readProjectIndex'),
    githubEnvironment: github.http ? { FACTORY_GITHUB_API_URL: github.http.baseUrl } : {},
    mcpEnvironment: {
      FACTORY_T3_MCP_ENDPOINT: 'http://controlled.invalid/mcp',
      FACTORY_T3_MCP_AUTHORIZATION_FILE: authorizationFile,
      FACTORY_T3_OBSERVER_ORIGIN: observations.origin,
    },
    save: async (patch: object) => {
      const next = `${configFile}.next`;
      await writeFile(next, JSON.stringify({ ...config, ...patch }));
      await rename(next, configFile);
    },
    calls: () => readTrace(join(directory, 'calls.jsonl'), traceFiles),
    githubRequests: () => readTrace(join(directory, 'github-requests.jsonl'), traceFiles),
    observationConnections: observations.connections,
    cleanup: async () => {
      try {
        await Promise.all([persistent?.close(), observations.close(), github.stop()]);
      } finally {
        await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    },
  };
}
