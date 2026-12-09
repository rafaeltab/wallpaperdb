#!/usr/bin/env node
import nodeProcess from 'node:process';
import { pathToFileURL } from 'node:url';
import {
  readFileSync,
  writeFileSync,
  renameSync,
  existsSync,
  appendFileSync,
  lstatSync,
  readdirSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { execFileSync } from 'node:child_process';

// setup.ts copies this protocol into the fixture's standalone CLI.
function requireProtocolInput<T>(value: T, description: string): NonNullable<T> {
  if (value == null) throw new Error(`Missing controlled protocol input: ${description}`);
  return value;
}

function matchProtocol(input: string, pattern: RegExp): RegExpMatchArray {
  return requireProtocolInput(input.match(pattern), pattern.source);
}

/** Controlled response for the admission-time WallpaperDB Project status read. */
export function projectStatusResponse(issue: number, status: string | null = 'Planned') {
  return {
    data: {
      repository: {
        issue: {
          number: issue,
          url: `https://github.com/rafaeltab/wallpaperdb/issues/${issue}`,
          projectItems: {
            nodes:
              status === null
                ? []
                : [
                    {
                      project: { number: 7, owner: { login: 'rafaeltab' } },
                      fieldValueByName: { name: status },
                    },
                  ],
            pageInfo: { hasNextPage: false },
          },
        },
      },
    },
  };
}

/** Whether controlled GitHub arguments request the admission-time project status. */
export function projectStatusRequest(args: readonly string[]) {
  if (args[0] !== 'api' || args[1] !== 'graphql') return undefined;
  const query = args.find(
    (arg) =>
      arg.startsWith('query=') &&
      arg.includes('repository(owner:"rafaeltab",name:"wallpaperdb") { issue(number:') &&
      arg.includes('fieldValueByName(name:"Status")') &&
      !arg.includes('assignees')
  );
  const issue = query && /issue\(number:(\d+)\)/.exec(query)?.[1];
  return issue ? Number(issue) : undefined;
}

export function readLooseHead(origin: string, branch: string): string | undefined {
  if (!/^[\w-]+(?:\/[\w-]+)*$/.test(branch)) return undefined;
  try {
    const ref = join(origin, 'refs', 'heads', branch);
    if (!lstatSync(ref).isFile()) return undefined;
    const head = readFileSync(ref, 'utf8');
    return /^[0-9a-f]{40}\n$/.test(head) ? head.slice(0, -1) : undefined;
  } catch {
    // Let Git resolve missing or unreadable loose refs, including packed refs.
    return undefined;
  }
}

class ProtocolExit {
  declare code: number;
  constructor(code: number) {
    this.code = code;
  }
}

// Reuse the same controlled protocol over the CLI and the existing adapter transport seam.
/**
 * @param {NodeJS.ProcessEnv} environment
 * @param {string[]} argv
 * @param {Pick<Console, 'log' | 'error'>} output
 * @param {AbortSignal} [signal]
 * @param {number} [pid]
 */
export async function runProtocol(
  environment: NodeJS.ProcessEnv,
  argv: string[],
  output: Pick<Console, 'log' | 'error'>,
  signal?: AbortSignal,
  pid = nodeProcess.pid
): Promise<number> {
  signal?.throwIfAborted();
  const process = {
    env: environment,
    argv,
    pid,
    stderr: { write: (text: string) => output.error(text) },
    exit: (code: number): never => {
      throw new ProtocolExit(code);
    },
  };
  const console = output;
  try {
    const config = JSON.parse(
      readFileSync(
        requireProtocolInput(process.env.FACTORY_FIXTURE, 'FACTORY_FIXTURE path'),
        'utf8'
      )
    );
    const publishResource = (path: string, resource: object) => {
      const next = `${path}.${process.pid}.next`;
      writeFileSync(next, JSON.stringify(resource));
      renameSync(next, path);
    };
    const args = process.argv.slice(2);
    const apiResource = args[1]?.slice(args[1].lastIndexOf('/') + 1) ?? '';
    const managedEdit =
      args[0] === 'api' && args.includes('PATCH')
        ? /^repos\/rafaeltab\/wallpaperdb\/pulls\/(\d+)$/.exec(args[1])
        : null;
    const planningFixture = Boolean(config.planning);
    // The Project these fixtures sync also feeds the planner. Unless a test scripts
    // its planner, it proposes nothing and leaves the work to the test.
    if (!planningFixture && !config.planner && (config.manualIssues?.length || config.join))
      config.planner = { proposal: { selected: [], deferred: [] } };
    const joinStatePath = join(config.directory, 'join-live.json');
    const readJoinState = () =>
      existsSync(joinStatePath) ? JSON.parse(readFileSync(joinStatePath, 'utf8')) : config.join;
    // The join fixture's one view of a pull request, served to `pr view` and to the sync.
    // biome-ignore lint/suspicious/noExplicitAny: controlled fixture state is free-form JSON
    const joinPullView = (state: any, number: number, needs: (field: string) => boolean) => {
      const git = (...values: string[]) =>
        execFileSync('git', ['-C', config.repository, ...values], { encoding: 'utf8' }).trim();
      const item = state.prs[String(number)];
      const looseOrigin = config.joinLooseHeadOrigin;
      const readHead = () =>
        (looseOrigin && looseOrigin === join(config.directory, 'remote.git')
          ? readLooseHead(looseOrigin, item.branch)
          : undefined) ??
        git('ls-remote', '--heads', 'origin', `refs/heads/${item.branch}`).split(/\s/)[0];
      const head =
        needs('headRefOid') || needs('statusCheckRollup') ? (item.head ?? readHead()) : undefined;
      const pending =
        config.pendingChecks?.[number] === 'always' ||
        (config.pendingChecks?.[number] === 'rewritten' &&
          head !== state.originalHeads?.[String(number)]);
      return {
        number,
        isCrossRepository: false,
        url: `https://github.com/rafaeltab/wallpaperdb/pull/${number}`,
        closingIssuesReferences: config.missingClosingLink
          ? []
          : [{ url: `https://github.com/rafaeltab/wallpaperdb/issues/${number - 100}` }],
        headRefOid: head,
        headRefName: item.branch,
        baseRefName: item.base,
        baseRefOid: needs('baseRefOid')
          ? item.observeRemoteBase
            ? git('ls-remote', '--heads', 'origin', `refs/heads/${item.base}`).split(/\s/)[0]
            : git('rev-parse', item.base)
          : undefined,
        author: item.author === undefined ? { login: 'rafaeltab' } : item.author,
        body: item.body ?? '',
        comments: item.comments ?? [],
        state: item.state ?? 'OPEN',
        isDraft: false,
        mergeable: 'MERGEABLE',
        statusCheckRollup: ['Build, Lint, and Test', 'E2E Tests', 'Container E2E Tests'].map(
          (name: string) => ({
            name,
            status: pending ? 'IN_PROGRESS' : 'COMPLETED',
            conclusion: pending
              ? null
              : head === state.originalHeads?.[String(number)] ||
                  (state.failingCheck && state.failingCheck !== name)
                ? 'SUCCESS'
                : (state.newCI ?? 'SUCCESS'),
          })
        ),
      };
    };
    // Manual-operation fixtures still serve the background observation queries.
    // Reuse the project protocol without inventing discoverable admissions.
    const syncQuery =
      basename(process.argv[1]) === 'gh' &&
      args[0] === 'api' &&
      args[1] === 'graphql' &&
      (args.join(' ').includes('projectV2(number:7)') ||
        /[ip]\d+:(?:issue|pullRequest)\(number:|c\d+:node\(id:/.test(args.join(' ')));
    const observationQuery = !config.planning && syncQuery;
    if (observationQuery)
      config.planning = {
        issues: [
          ...new Set<number>([
            ...(config.manualIssues ?? []),
            ...[...args.join(' ').matchAll(/i\d+:issue\(number:(\d+)\)/g)].map((match) =>
              Number(match[1])
            ),
          ]),
        ].map((number) => ({
          number,
          url: `https://github.com/rafaeltab/wallpaperdb/issues/${number}`,
          title: config.issueTitle ?? 'Controlled issue',
          updatedAt: '2026-11-13T00:00:00Z',
          body: config.body ?? '',
          state: config.issueStates?.[number] ?? 'OPEN',
          author: { login: 'rafaeltab' },
          labels: (config.manualIssues ?? []).includes(number)
            ? [{ id: 'ready', name: 'ready-for-agent', color: 'abcdef' }]
            : [],
          assignees: [],
          comments: [],
        })),
      };
    // The join fixture's issues and pull requests are on the Project the sync reads.
    if (syncQuery && config.join) {
      const state = readJoinState();
      const connection = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false } });
      const pulls = Object.keys(state.prs ?? {}).flatMap((key) => {
        let view: ReturnType<typeof joinPullView>;
        try {
          view = joinPullView(state, Number(key), () => true);
        } catch {
          // A pull request whose branches this fixture never published is not on the Project.
          return [];
        }
        const conclusions = view.statusCheckRollup.map((check) => check.conclusion);
        return [
          {
            __typename: 'PullRequest',
            number: view.number,
            url: view.url,
            state: view.state,
            mergeable: view.mergeable,
            headRefOid: view.headRefOid,
            headRefName: view.headRefName,
            baseRefOid: view.baseRefOid,
            baseRefName: view.baseRefName,
            reviewDecision: null,
            reviews: connection([]),
            closingIssuesReferences: connection(
              view.closingIssuesReferences.map(({ url }) => ({
                number: Number(url.split('/').at(-1)),
                url,
              }))
            ),
            commits: {
              nodes: [
                {
                  commit: {
                    oid: view.headRefOid,
                    statusCheckRollup: {
                      state: conclusions.includes(null)
                        ? 'PENDING'
                        : conclusions.every((conclusion) => conclusion === 'SUCCESS')
                          ? 'SUCCESS'
                          : 'FAILURE',
                      contexts: connection(
                        view.statusCheckRollup.map((check) => ({
                          __typename: 'CheckRun',
                          id: `${view.number}-${check.name}`,
                          ...check,
                        }))
                      ),
                    },
                  },
                },
              ],
            },
          },
        ];
      });
      const consumers = Object.keys(state.issueBodyContext ?? {}).map(Number);
      const owners = config.missingClosingLink ? [] : pulls.map((pull) => pull.number - 100);
      // A test that declares its own planning issues keeps them; the owners its pull
      // requests close must still exist for the sync to hydrate.
      const declared = new Set<number>(
        planningFixture
          ? config.planning.issues.map((issue: { number: number }) => issue.number)
          : []
      );
      const joined = [...new Set([...(planningFixture ? [] : consumers), ...owners])].filter(
        (number) => !declared.has(number)
      );
      config.planning.issues = [
        ...config.planning.issues.filter(
          (issue: { number: number }) => !joined.includes(issue.number)
        ),
        ...joined.map((number) => ({
          number,
          url: `https://github.com/rafaeltab/wallpaperdb/issues/${number}`,
          title: config.issueTitle ?? 'Controlled issue',
          updatedAt: '2026-11-13T00:00:00Z',
          body: state.evidence + (state.issueBodyContext?.[number] ?? ''),
          state:
            config.issueStates?.[number] ??
            (state.closedIssues?.includes(number) ? 'CLOSED' : 'OPEN'),
          author:
            state.issueAuthors?.[number] === undefined
              ? { login: 'rafaeltab' }
              : state.issueAuthors[number],
          // Only dependents wait to be admitted; the owners of published work already were.
          labels: consumers.includes(number)
            ? [{ id: 'ready', name: 'ready-for-agent', color: 'abcdef' }]
            : [],
          assignees: [],
          comments: [],
        })),
      ];
      const listed = new Set(pulls.map((pull) => pull.number));
      config.planning.openPulls = [
        ...(config.planning.openPulls ?? []).filter(
          (pull: { number: number }) => !listed.has(pull.number)
        ),
        ...pulls,
      ];
    }
    // One GitHub answers both reads: a prerequisite pull request served to `pr view`
    // is the same open pull request the project sync collects.
    if (config.planning && basename(process.argv[1]) === 'gh' && config.prerequisiteHeads) {
      const declared = new Set(
        [
          ...(config.planning.openPulls ?? []),
          ...Object.values(config.planning.nativePulls ?? {}).flat(),
        ]
          .map((pull: { number: number }) => pull.number)
          .concat(Object.keys(config.planning.hydratedPulls ?? {}).map(Number))
      );
      const connection = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false } });
      const implied = Object.entries(config.prerequisiteHeads)
        .filter(([number, head]) => head && !declared.has(Number(number)))
        .map(([number, head]) => ({
          __typename: 'PullRequest',
          number: Number(number),
          url: `https://github.com/rafaeltab/wallpaperdb/pull/${number}`,
          state: 'OPEN',
          mergeable: 'MERGEABLE',
          headRefOid: head,
          headRefName: `factory/pr-${number}`,
          baseRefOid: config.base ?? 'a'.repeat(40),
          baseRefName: 'main',
          reviewDecision: null,
          reviews: connection([]),
          closingIssuesReferences: connection([]),
          commits: {
            nodes: [
              {
                commit: {
                  oid: head,
                  statusCheckRollup: {
                    state: config.prerequisiteCI ?? 'SUCCESS',
                    contexts: connection(
                      ['Build, Lint, and Test', 'E2E Tests', 'Container E2E Tests'].map((name) => ({
                        __typename: 'CheckRun',
                        id: `${number}-${name}`,
                        name,
                        status: 'COMPLETED',
                        conclusion: config.prerequisiteCI ?? 'SUCCESS',
                      }))
                    ),
                  },
                },
              },
            ],
          },
        }));
      if (implied.length)
        config.planning.openPulls = [...(config.planning.openPulls ?? []), ...implied];
    }
    const stageHeld = (resource: { stage?: string; status?: string } | null) =>
      !['failed', 'interrupted', 'cancelled'].includes(
        config.overrides?.status ?? resource?.status
      ) &&
      ((resource?.stage === 'implementation' && config.holdImplementation) ||
        (resource?.stage === 'review' && config.holdReview) ||
        (resource?.stage === 'publication' && config.holdPublication));
    const hold = async (boundary: string | null) => {
      if (boundary === null) return;
      const separate = config.holds?.includes(boundary);
      if (!separate && config.hold !== boundary) return;
      writeFileSync(join(config.directory, separate ? `held-${boundary}` : 'held'), boundary);
      writeFileSync(join(config.directory, `held-${boundary}.pid`), String(process.pid));
      const { setTimeout } = await import('node:timers/promises');
      const deadline = Date.now() + 20000;
      while (!existsSync(join(config.directory, separate ? `release-${boundary}` : 'release'))) {
        if (Date.now() > deadline) throw new Error('Controlled protocol hold expired');
        // biome-ignore lint/plugin/noTestSetTimeout: standalone child CLI fixture (outside Vitest) polling for release marker with a bounded deadline
        await setTimeout(20, undefined, { signal });
      }
      writeFileSync(join(config.directory, 'released'), boundary);
    };
    if (!environment.FACTORY_WS_FIXTURE)
      appendFileSync(
        join(config.directory, 'calls.jsonl'),
        `${JSON.stringify({ binary: basename(process.argv[1]), args })}\n`
      );
    if (args[0] === 'auth' && args[1] === 'session') {
      if (args[2] === 'issue')
        console.log(
          JSON.stringify({
            sessionId: 'controlled-observer-session',
            token: 'controlled-observer',
            scopes: ['orchestration:read'],
            method: 'bearer-access-token',
            expiresAt: new Date(Date.now() + 30 * 86400000).toISOString(),
          })
        );
      process.exit(0);
    }
    if (args[0] === 'acp-mcp-call' && args[1] === 't3_thread_configure') {
      const { threadId } = JSON.parse(args[2]);
      const resource =
        threadId === 'planner-thread'
          ? JSON.parse(readFileSync(join(config.directory, 'planner.json'), 'utf8'))
          : JSON.parse(
              readFileSync(
                join(
                  config.directory,
                  config.parallel
                    ? `resource-${threadId.replaceAll('/', '-')}.json`
                    : 'resource.json'
                ),
                'utf8'
              )
            );
      console.log(
        JSON.stringify({
          structuredContent: {
            threadId,
            modelSelection: {
              instanceId: resource.providerInstanceId ?? 'codex',
              model: resource.model,
              options: resource.options ?? [],
            },
            runtimeMode: resource.runtimeMode ?? 'full-access',
          },
        })
      );
      process.exit(0);
    }
    if (args[0] === 'acp-mcp-call' && args[1] === 'orchestrator_capabilities') {
      console.log(
        JSON.stringify({
          structuredContent: (JSON.parse(args[2]).search
            ? config.executionSearchCatalog
            : undefined) ??
            config.executionCatalog ?? {
              runtimeMode: 'full-access',
              providers: [
                {
                  providerInstanceId: 'codex',
                  constraints: [],
                  models: [
                    {
                      id: 'gpt-6.1-sol',
                      options: [
                        { id: 'reasoningEffort', values: ['low', 'high'] },
                        { id: 'serviceTier', values: ['default', 'priority'] },
                      ],
                    },
                    {
                      id: 'gpt-6.2-sol',
                      options: [
                        { id: 'reasoningEffort', values: ['low', 'high'] },
                        { id: 'serviceTier', values: ['default', 'priority'] },
                      ],
                    },
                  ],
                },
              ],
            },
        })
      );
      process.exit(0);
    }
    if (args[0] === 'acp-mcp-call' && args[1] === 't3_thread_launch') {
      const input = JSON.parse(args[2]);
      const options = input.modelSelection.options ?? [];
      const code = await runProtocol(
        environment,
        [
          argv[0],
          argv[1],
          'thread',
          'start',
          input.projectId,
          input.message,
          '--title',
          input.title,
          '--provider',
          input.modelSelection.instanceId,
          '--model',
          input.modelSelection.model,
          ...(input.workspaceStrategy
            ? [
                '--worktree',
                input.workspaceStrategy.baseRef,
                '--branch',
                input.workspaceStrategy.branch,
              ]
            : []),
          '--execution-options',
          JSON.stringify(options),
          '--permission-level',
          input.runtimeMode ?? '',
          '--json',
        ],
        {
          log: (value) => console.log(JSON.stringify({ structuredContent: JSON.parse(value) })),
          error: (value) => console.error(value),
        },
        signal,
        pid
      );
      process.exit(code);
    }
    if (
      basename(process.argv[1]) === 'gh' &&
      args[0] === 'api' &&
      args[1] === 'graphql' &&
      args
        .join(' ')
        .includes('number url state body author { login } labels(first:100) { nodes { name }')
    )
      await hold('fresh-admission-check');
    if (
      basename(process.argv[1]) === 'gh' &&
      args[0] === 'api' &&
      args[1] === 'graphql' &&
      args.join(' ').includes('projectV2(number:7)')
    ) {
      await hold('github-observation');
      // Planning discovers work from the sync, so its boundaries hold the project read.
      if (planningFixture) {
        await hold('planning-read');
        await hold(
          existsSync(join(config.directory, 'planner.json'))
            ? 'planning-freshness'
            : 'planning-discovery'
        );
      }
    }
    if (basename(process.argv[1]) === 'gh' && process.env.GH_DEBUG === 'api') {
      appendFileSync(
        join(config.directory, 'github-requests.jsonl'),
        `${JSON.stringify({ at: Date.now(), args })}\n`
      );
      const permissionProbe =
        args[1] === 'repos/rafaeltab/wallpaperdb/actions/runs?per_page=1'
          ? 'actions'
          : args[1] === 'repos/rafaeltab/wallpaperdb/pulls?per_page=1'
            ? 'pulls'
            : args[1] === 'repos/rafaeltab/wallpaperdb/issues?per_page=1'
              ? 'issues'
              : args[1] === 'repos/rafaeltab/wallpaperdb'
                ? 'repository'
                : args.some((a) => a.includes('query FactoryStartupProject'))
                  ? 'project'
                  : undefined;
      const permission = permissionProbe && config.permissions?.[permissionProbe];
      const rate = config.githubRate ?? {};
      const resource = args[0] === 'api' && args[1] !== 'graphql' ? 'core' : 'graphql';
      const status = permission?.status ?? rate.status ?? 200;
      process.stderr.write(
        `< HTTP/2.0 ${status} Fixture\n` +
          `< X-Ratelimit-Resource: ${resource}\n` +
          `< X-Ratelimit-Limit: ${rate.limit ?? 1000000}\n` +
          `< X-Ratelimit-Remaining: ${rate.remaining ?? 999999}\n` +
          `< X-Ratelimit-Reset: ${rate.reset ?? config.githubQuotaReset}\n` +
          (permission?.retryAfter || rate.retryAfter
            ? `< Retry-After: ${permission?.retryAfter ?? rate.retryAfter}\n`
            : '') +
          (permission?.scopes ? `< X-OAuth-Scopes: ${permission.scopes}\n` : '') +
          '<\n'
      );
      if (status !== 200) {
        if (permission?.error) process.stderr.write(`gh: ${permission.error} (HTTP ${status})\n`);
        console.log(
          JSON.stringify({ message: permission?.error ?? 'Controlled provider failure' })
        );
        process.exit(1);
      }
      if (rate.limited && resource === 'graphql') {
        process.stderr.write(
          '{"errors":[{"type":"RATE_LIMITED","message":"Secondary rate limit"}]}\n'
        );
        process.exit(1);
      }
      if (args[0] === 'api' && args[1] === 'rate_limit') {
        await hold('github-bootstrap');
        console.log(
          JSON.stringify({
            resources: Object.fromEntries(
              [
                ...['core', 'graphql', 'search'],
                ...(rate.unavailableResource ? ['code_search'] : []),
              ].map((name) => [
                name,
                {
                  limit: name === 'code_search' ? 0 : (rate.limit ?? 1000000),
                  remaining: name === 'code_search' ? 0 : (rate.remaining ?? 999999),
                  reset: rate.reset ?? config.githubQuotaReset,
                },
              ])
            ),
          })
        );
        process.exit(0);
      }
      const log = console.log;
      console.log = (...values) => {
        if (
          args[0] === 'api' &&
          args[1] === 'graphql' &&
          args.some((a) => a.includes('factoryRateLimit:'))
        ) {
          const value = JSON.parse(values[0]);
          for (const page of Array.isArray(value) ? value : [value])
            if (page?.data)
              page.data.factoryRateLimit = {
                cost: rate.cost ?? 1,
                limit: rate.limit ?? 1000000,
                remaining: rate.remaining ?? 999999,
                resetAt: new Date((rate.reset ?? config.githubQuotaReset) * 1000).toISOString(),
              };
          values[0] = JSON.stringify(value);
        }
        log(...values);
      };
      if (permission || (permissionProbe && permissionProbe !== 'repository')) {
        console.log(JSON.stringify(permission?.body ?? null));
        process.exit(0);
      }
    }
    if (args[0] === 'acp-mcp-call' && args[1] === 't3_environment_read') {
      console.log(
        JSON.stringify(
          config.metadataUnavailable
            ? { isError: true }
            : { structuredContent: { environmentId: 'controlled-environment' } }
        )
      );
      process.exit(0);
    }
    if (args[0] === 'acp-mcp-call' && args[1] === 't3_thread_list') {
      if (config.lineagePages) {
        const { cursor } = JSON.parse(args[2]);
        const page = config.lineagePages[cursor ?? 'first'];
        if (!page) throw new Error('Unexpected lineage cursor');
        console.log(JSON.stringify({ structuredContent: page }));
        process.exit(0);
      }
      const resources = readdirSync(config.directory)
        .filter((name) => /^resource(?:-.*)?\.json$/.test(name))
        .map((name) => ({
          ...JSON.parse(readFileSync(join(config.directory, name), 'utf8')),
          parentThreadId: null,
        }));
      console.log(
        JSON.stringify({
          structuredContent: {
            threads: [
              ...resources,
              ...readdirSync(config.directory)
                .filter((name) => /^restacker.*\.json$/.test(name))
                .map((name) => ({
                  threadId: JSON.parse(readFileSync(join(config.directory, name), 'utf8')).thread
                    .threadId,
                  parentThreadId: null,
                })),
              ...(config.descendants ?? []),
            ],
            nextCursor: config.lineageTruncated ? 1 : null,
          },
        })
      );
      process.exit(0);
    }
    if (args[0] === 'acp-mcp-call' && args[1] === 't3_thread_organize') {
      const input = JSON.parse(args[2]);
      if (input.action !== 'settle' || input.threadId !== 'planner-thread')
        throw new Error('Unexpected planner cleanup');
      if (config.planner?.settleFails) throw new Error('Controlled settlement failure');
      await hold('planner-settle');
      if (config.planner?.settleDelayMs) {
        const { setTimeout } = await import('node:timers/promises');
        // biome-ignore lint/plugin/noTestSetTimeout: deliberate settlement latency stimulus in standalone child CLI fixture
        await setTimeout(config.planner.settleDelayMs, undefined, { signal });
      }
      if (!config.planner?.settleUnconfirmed)
        writeFileSync(join(config.directory, 'planner-settled'), 'true');
      console.log(JSON.stringify({ structuredContent: { sequence: 1 } }));
      process.exit(0);
    }
    if (
      args[0] === 'acp-mcp-call' &&
      args[1] === 't3_thread_interrupt' &&
      JSON.parse(args[2]).threadId === 'planner-thread'
    ) {
      if (config.planner?.interruptFails)
        throw new Error('Controlled planner interruption failure');
      if (config.planner?.interruptCompletes)
        writeFileSync(join(config.directory, 'planner-interrupted'), 'true');
      console.log(
        JSON.stringify({
          structuredContent: { status: 'interrupt_requested', threadId: 'planner-thread' },
        })
      );
      process.exit(0);
    }
    // Admission rereads the WallpaperDB Project status; default issues to Planned.
    // Planning and observation fixtures default ready issues to the Planned WallpaperDB item.
    const defaultProjectItems = [
      {
        project: { id: 'project', title: 'WallpaperDB', number: 7, owner: { login: 'rafaeltab' } },
        priority: null,
        size: null,
        fieldValueByName: { name: 'Planned', optionId: 'status-planned' },
      },
    ];
    const statusIssue = basename(process.argv[1]) === 'gh' ? projectStatusRequest(args) : undefined;
    if (statusIssue !== undefined && config.projectStatusFailure) {
      console.log(JSON.stringify({ errors: [{ message: 'Resource not accessible' }], data: null }));
      process.exit(0);
    }
    if (statusIssue !== undefined) {
      console.log(
        JSON.stringify(
          projectStatusResponse(
            statusIssue,
            config.projectStatuses?.[statusIssue] === undefined
              ? 'Planned'
              : config.projectStatuses[statusIssue]
          )
        )
      );
      process.exit(0);
    }
    const earlyFlag = (name: string) => args[args.indexOf(name) + 1];
    if (
      basename(process.argv[1]) === 'gh' &&
      args[0] === 'api' &&
      args[1] === 'graphql' &&
      earlyFlag('-f')?.includes('closedByPullRequestsReferences') &&
      !earlyFlag('-f')?.includes('includeClosedPrs:true')
    ) {
      const number = Number(matchProtocol(earlyFlag('-f'), /issue\(number:(\d+)\)/)[1]);
      console.log(
        JSON.stringify({
          data: {
            repository: {
              nameWithOwner: 'rafaeltab/wallpaperdb',
              defaultBranchRef: {
                name: config.defaultBranch?.name ?? 'main',
                target: { oid: config.defaultBranch?.tip },
              },
              issue: {
                number,
                state: config.issueStates?.[number] ?? 'OPEN',
                closedByPullRequestsReferences: {
                  nodes: (config.landedPrerequisites?.[number] ?? []).map((pr: number) => ({
                    number: pr,
                    url: `https://github.com/rafaeltab/wallpaperdb/pull/${pr}`,
                  })),
                  pageInfo: { hasNextPage: config.landingTruncated ?? false },
                },
              },
            },
          },
        })
      );
      process.exit(0);
    }
    if (
      basename(process.argv[1]) === 'gh' &&
      args[0] === 'api' &&
      /^repos\/rafaeltab\/wallpaperdb\/pulls\/\d+$/.test(args[1]) &&
      Object.hasOwn(config.mergedPrerequisites ?? {}, apiResource)
    ) {
      console.log(JSON.stringify(config.mergedPrerequisites?.[apiResource] ?? null));
      process.exit(0);
    }
    if (
      (config.restack || config.automaticReviews) &&
      basename(process.argv[1]) === 't3' &&
      !args.includes('--help') &&
      (args[1] === 'list' ||
        (args[1] === 'start' && args[3]?.includes('Operation ')) ||
        args[2]?.startsWith('restacker') ||
        (args[0] === 'acp-mcp-call' &&
          args[2] &&
          JSON.parse(args[2]).threadId?.startsWith('restacker')))
    ) {
      config.restack ??= { outcome: 'SIMPLE', review: true };
      const records = readdirSync(config.directory)
        .filter((name) => /^restacker.*\.json$/.test(name))
        .map((name) => ({
          name,
          state: JSON.parse(readFileSync(join(config.directory, name), 'utf8')),
        }));
      const selected = records.find(
        ({ state }) =>
          state.thread.threadId ===
          (args[0] === 'acp-mcp-call' ? JSON.parse(args[2]).threadId : args[2])
      );
      const automatic =
        (args[1] === 'start' && args[3]?.includes('Automatic replay review.')) ||
        selected?.state.automatic === true;
      if (automatic)
        config.restack = { outcome: 'SIMPLE', review: config.automaticReview !== false };
      const path = join(
        config.directory,
        automatic && args[1] === 'start'
          ? `restacker-${matchProtocol(args[3], /Operation ([a-f0-9]+)\./)[1]}.json`
          : (selected?.name ?? 'restacker.json')
      );
      const flag = (name: string) => args[args.indexOf(name) + 1];
      let state = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
      const git = (cwd: string, ...values: string[]) =>
        execFileSync('git', values, {
          cwd,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }).trim();
      if (
        args[0] === 'acp-mcp-call' &&
        args[1] === 't3_thread_read' &&
        JSON.parse(args[2]).view === 'activity'
      ) {
        console.log(
          JSON.stringify({
            structuredContent: {
              thread: {
                ...state.thread,
                activeRunId: null,
                pendingBackgroundTasks: [],
                blockedOnThreadWait: false,
                pullRequests: [],
              },
              recentRuns: [
                {
                  runId: state.thread.latestRunId,
                  ordinal: state.thread.latestRunOrdinal ?? state.thread.runCount,
                  startedAt: null,
                },
              ],
              items:
                config.restack.question && state.thread.pendingRequestCount > 0
                  ? [
                      {
                        itemId: 'restack-question',
                        updatedAt: '2026-11-20T12:00:00.000Z',
                        type: 'user_input_request',
                        runId: state.thread.latestRunId,
                        status: 'waiting',
                        text: config.restack.question,
                        sourceThreadId: state.thread.threadId,
                        visibility: 'local',
                      },
                    ]
                  : [],
              hasMore: false,
              nextPosition: null,
            },
          })
        );
      } else if (args[0] === 'acp-mcp-call') {
        console.log(
          JSON.stringify({
            structuredContent: {
              thread: { latestRunId: state.thread.latestRunId },
              items: config.restack.question
                ? [
                    {
                      itemId: 'restack-question',
                      updatedAt: '2026-11-20T12:00:00.000Z',
                      runId: state.thread.latestRunId,
                      type: 'user_input_request',
                      status: 'waiting',
                      text: config.restack.question,
                      sourceThreadId: 'restacker',
                      visibility: 'local',
                    },
                  ]
                : [],
              hasMore: false,
              nextPosition: null,
            },
          })
        );
      } else if (args[1] === 'start') {
        const prompt = args[3];
        const operation = matchProtocol(prompt, /Operation ([a-f0-9]+)\./)[1];
        const managedConflict = prompt.includes('the PR number');
        const implemented = matchProtocol(
          prompt,
          managedConflict ? /pull\/(\d+)/ : /issues\/(\d+)/
        )[1];
        const [onto, parent] = matchProtocol(prompt, /--onto ([a-f0-9]+) ([a-f0-9]+)/).slice(1);
        const worktree = join(config.directory, `recovery-worker-${operation}`);
        git(
          config.repository,
          'worktree',
          'add',
          '-b',
          flag('--branch'),
          worktree,
          flag('--worktree')
        );
        try {
          git(worktree, 'rebase', '--onto', onto, parent);
        } catch {
          if (!managedConflict || !config.stopManagedRebaseAtConflict) {
            writeFileSync(
              join(worktree, 'shared.txt'),
              config.restack.outcome === 'COMPLEX'
                ? `export const behavior = () => 'resolved D and C behavior${state?.operation && state.operation !== operation ? ` ${operation}` : ''}';`
                : `resolved D and C behavior${state?.operation && state.operation !== operation ? ` ${operation}` : ''}`
            );
            git(worktree, 'add', 'shared.txt');
            execFileSync('git', ['-c', 'core.editor=true', 'rebase', '--continue'], {
              cwd: worktree,
              stdio: 'pipe',
            });
          }
        }
        const head = git(worktree, 'rev-parse', 'HEAD');
        const conflictCount = records.filter(({ state }) => !state.automatic).length;
        if (!automatic && state?.operation && state.operation !== operation)
          writeFileSync(
            join(config.directory, `restacker-${state.operation}.json`),
            JSON.stringify(state)
          );
        const requestedThreadId =
          automatic || conflictCount > 0 ? `restacker-${operation}` : 'restacker';
        state = {
          automatic,
          managedConflict,
          requestedThreadId,
          thread: {
            threadId: config.restack.responseThreadId ?? requestedThreadId,
            projectId: 'project-id',
            title: flag('--title'),
            branch: flag('--branch'),
            providerInstanceId: config.restack.reportedProvider ?? (flag('--provider') || 'codex'),
            model: flag('--model') || 'gpt-6.1-sol',
            options: args.includes('--execution-options')
              ? JSON.parse(flag('--execution-options'))
              : [],
            runtimeMode: args.includes('--permission-level')
              ? flag('--permission-level') || 'full-access'
              : 'full-access',
            worktreePath: worktree,
            status: config.restack.question ? 'waiting' : (config.recoveryStatus ?? 'completed'),
            pendingRequestCount: config.restack.question ? 1 : 0,
            latestRunId: 'resolve-run',
            runCount: config.restack.resolveRunCount ?? config.restack.resolveOrdinal ?? 1,
            latestRunOrdinal:
              config.restack.resolveRunCount === undefined
                ? undefined
                : config.restack.resolveOrdinal,
          },
          operation,
          onto,
          implemented,
          head,
          messages: [
            { role: 'user', text: `Factory instruction ${operation}:resolve.` },
            {
              role: 'assistant',
              ...(managedConflict ? { runId: 'prior-run' } : {}),
              text:
                managedConflict && config.omitRecoveryClassification
                  ? '<RESTACK>SIMPLE</RESTACK>'
                  : !managedConflict && config.restack.outcome && !config.omitRecoveryClassification
                    ? `<RESTACK>${config.restack.outcome}</RESTACK>`
                    : 'unknown',
            },
            {
              role: 'assistant',
              runId: config.restack.staleRun ? 'prior-run' : 'resolve-run',
              text:
                config.restack.question ??
                (managedConflict && !config.omitRecoveryClassification
                  ? `<RESTACK>${config.restack.outcome}</RESTACK>\n`
                  : '') +
                  JSON.stringify(
                    config.legacyRecoveryInitial
                      ? { operation, commit: head, outcome: '<RESTACK>SIMPLE</RESTACK>' }
                      : {
                          version: 1,
                          kind: 'state',
                          jobId:
                            config.restack.stale || config.restack.wrongDelivery
                              ? 'stale'
                              : operation,
                          implemented,
                          base: config.restack.wrongBase ? config.base : onto,
                          checked: config.recoveryChecked ?? head,
                          reviewed: automatic && config.restack.review ? head : undefined,
                          checks: {
                            format: true,
                            lint: true,
                            tests: true,
                            coverage: true,
                            crap: true,
                          },
                        }
                  ),
            },
          ],
        };
        writeFileSync(path, JSON.stringify(state));
        await hold('restack');
        if (config.restack.loseLaunch) process.exit(1);
        console.log(
          JSON.stringify({
            threadId: state.thread.threadId,
            projectId: 'project-id',
            runId: 'resolve-run',
          })
        );
      } else if (args[1] === 'send') {
        if (args[3].includes('Restack reconciliation ')) {
          if (config.dropRecoverySend) throw new Error('Controlled undelivered recovery send');
          state.thread.runCount += 1;
          if (state.thread.latestRunOrdinal !== undefined) state.thread.latestRunOrdinal += 1;
          state.thread.latestRunId = `reconciliation-${state.thread.runCount}`;
          state.thread.status = config.cancelRecoveryOnSend ? 'cancelled' : 'completed';
          const phase = matchProtocol(args[3], /Factory instruction [^:]+:(resolve|review)\./)[1];
          const head = git(state.thread.worktreePath, 'rev-parse', 'HEAD');
          state.messages.push(
            { role: 'user', text: args[3] },
            ...(!state.managedConflict
              ? [
                  {
                    role: 'assistant',
                    text: `<RESTACK>${config.restack.outcome ?? 'SIMPLE'}</RESTACK>`,
                  },
                ]
              : []),
            {
              role: 'assistant',
              runId: state.thread.latestRunId,
              text:
                (state.managedConflict && phase === 'resolve' && !config.omitRecoveryClassification
                  ? `<RESTACK>${config.restack.outcome}</RESTACK>\n`
                  : '') +
                JSON.stringify(
                  config.legacyRecoveryReply
                    ? {
                        operation: state.operation,
                        commit: head,
                        outcome: '<RESTACK>SIMPLE</RESTACK>',
                      }
                    : {
                        version: 1,
                        kind: 'state',
                        jobId:
                          config.restack.stale || config.restack.wrongDelivery
                            ? 'stale'
                            : state.operation,
                        implemented: state.implemented,
                        base: config.restack.wrongBase ? config.base : state.onto,
                        checked: head,
                        reviewed: (
                          state.automatic
                            ? config.reconcileReview
                            : phase === 'review' && config.restack.review
                        )
                          ? head
                          : undefined,
                        checks: {
                          format: true,
                          lint: true,
                          tests: true,
                          coverage: true,
                          crap: true,
                        },
                      }
                ),
            }
          );
          writeFileSync(path, JSON.stringify(state));
          await hold('recovery-send');
          if (config.loseRecoverySend) throw new Error('Controlled lost recovery response');
          console.log('{}');
          process.exit(0);
        }
        if (config.dropInitialReviewSend) throw new Error('Controlled undelivered initial review');
        if (!state.managedConflict) {
          const { DatabaseSync } = await import('node:sqlite');
          const shared = existsSync(join(config.directory, 'factory.sqlite'));
          const database = new DatabaseSync(
            join(config.directory, ...(shared ? [] : ['joins']), 'factory.sqlite'),
            { readOnly: true }
          );
          try {
            const snapshots = database
              .prepare('SELECT value FROM records WHERE name = ? AND namespace LIKE ?')
              .all('recovery-progress.json', shared ? 'joins/%' : '%')
              .map((record) => JSON.parse(String(record.value)));
            writeFileSync(
              join(config.directory, 'review-capacity-observed.json'),
              JSON.stringify(snapshots)
            );
          } finally {
            database.close();
          }
        }
        if (config.restack.repair) {
          writeFileSync(
            join(state.thread.worktreePath, 'shared.txt'),
            'resolved D and C after independent review'
          );
          git(state.thread.worktreePath, 'add', 'shared.txt');
          git(state.thread.worktreePath, 'commit', '-m', 'Repair C conflict after review');
          state.head = git(state.thread.worktreePath, 'rev-parse', 'HEAD');
        }
        state.thread.runCount =
          config.restack.reviewRunCount ??
          config.restack.reviewOrdinal ??
          state.thread.runCount + 1;
        state.thread.latestRunOrdinal =
          config.restack.reviewOrdinal ??
          (state.thread.latestRunOrdinal === undefined
            ? undefined
            : state.thread.latestRunOrdinal + 1);
        state.thread.latestRunId = 'review-run';
        state.messages = [
          { role: 'user', text: `Factory instruction ${state.operation}:review.` },
          {
            role: 'assistant',
            runId: 'review-run',
            text: JSON.stringify(
              config.legacyReviewReply
                ? {
                    operation: state.operation,
                    commit: state.head,
                    outcome: '<REVIEW>COMPLETE</REVIEW>',
                  }
                : {
                    version: 1,
                    kind: 'state',
                    jobId: state.operation,
                    implemented: state.implemented,
                    base: state.onto,
                    checked: git(state.thread.worktreePath, 'rev-parse', 'HEAD'),
                    reviewed: config.restack.review
                      ? git(state.thread.worktreePath, 'rev-parse', 'HEAD')
                      : undefined,
                    checks: { format: true, lint: true, tests: true, coverage: true, crap: true },
                  }
            ),
          },
        ];
        writeFileSync(path, JSON.stringify(state));
        if (config.loseInitialReviewSend)
          throw new Error('Controlled lost initial review response');
        console.log('{}');
      } else if (args[1] === 'list') {
        if (args[2] !== '--project' || !args[3] || args[4] !== '--json' || args.length !== 5)
          throw new Error('Expected t3 thread list --project <project-id> --json');
        console.log(
          JSON.stringify([
            ...(config.joinWriter ? [{ threadId: 'writer-C', title: 'Controlled writer' }] : []),
            ...readdirSync(config.directory)
              .filter((name) => /^resource.*\.json$/.test(name))
              .map((name) => JSON.parse(readFileSync(join(config.directory, name), 'utf8'))),
            ...records.flatMap(({ state }) =>
              Array.from({ length: config.duplicate ? 2 : 1 }, () => ({
                threadId: state.requestedThreadId ?? state.thread.threadId,
                title: state.thread.title,
              }))
            ),
          ])
        );
      } else console.log(JSON.stringify(state));
      process.exit(0);
    }
    if (
      basename(process.argv[1]) === 'gh' &&
      args[0] === 'api' &&
      args[1] === 'repos/rafaeltab/wallpaperdb' &&
      !config.landing
    ) {
      console.log(JSON.stringify({ default_branch: config.defaultBranch?.name ?? 'main' }));
      process.exit(0);
    }
    if (
      basename(process.argv[1]) === 'gh' &&
      args[0] === 'api' &&
      args[1].includes('/pulls/') &&
      !managedEdit &&
      (!config.landing ||
        (Number(apiResource) !== config.landing.pr &&
          !Object.hasOwn(config.landing.merges ?? {}, apiResource)))
    ) {
      console.log(
        JSON.stringify({
          merged: false,
          merge_commit_sha: null,
          head: { sha: 'a'.repeat(40) },
          base: { ref: 'main' },
        })
      );
      process.exit(0);
    }
    if (
      config.nativeLandingStacks &&
      basename(process.argv[1]) === 'gh' &&
      args[0] === 'api' &&
      args[1].includes('/stacks?pull_request=')
    ) {
      const requested = Number(args[1].split('pull_request=')[1]);
      console.log(
        JSON.stringify(
          config.nativeLandingStacks.filter((stack: { pull_requests: { number: number }[] }) =>
            stack.pull_requests.some(({ number }) => number === requested)
          )
        )
      );
      process.exit(0);
    }
    if (
      config.landing &&
      basename(process.argv[1]) === 'gh' &&
      args[0] === 'api' &&
      !managedEdit &&
      (args[1] === 'repos/rafaeltab/wallpaperdb' ||
        args[1].includes('/compare/') ||
        (args[1].includes('/pulls/') &&
          (Number(apiResource) === config.landing.pr ||
            Object.hasOwn(config.landing.merges ?? {}, apiResource))))
    ) {
      const value = config.landing.merges?.[apiResource] ?? config.landing;
      if (args[1].includes('/compare/'))
        console.log(
          JSON.stringify({
            status: value.reachable === false ? 'diverged' : 'ahead',
            merge_base_commit: { sha: args[1].split('/compare/')[1].split('...')[0] },
          })
        );
      else if (args[1].includes('/pulls/'))
        console.log(
          JSON.stringify({
            merged: true,
            merge_commit_sha: value.merge,
            merged_at: value.mergedAt,
            html_url: 'https://github.com/rafaeltab/wallpaperdb/pull/' + apiResource,
            head: { sha: value.head },
            base: { ref: value.base ?? 'main', repo: { full_name: 'rafaeltab/wallpaperdb' } },
          })
        );
      else console.log(JSON.stringify({ default_branch: config.defaultBranch?.name ?? 'main' }));
      process.exit(0);
    }
    if (
      config.landing &&
      basename(process.argv[1]) === 'gh' &&
      args[0] === 'issue' &&
      args.includes('state,projectItems')
    ) {
      console.log(
        JSON.stringify({
          state: config.landing.issueState ?? 'CLOSED',
          projectItems: [
            { title: 'WallpaperDB', status: { name: config.landing.status ?? 'Done' } },
          ],
        })
      );
      process.exit(0);
    }
    if (config.joinWriter && basename(process.argv[1]) === 't3') {
      console.log(
        JSON.stringify(
          args[1] === 'list'
            ? [{ threadId: 'writer-C' }]
            : {
                thread: {
                  projectId: 'project-id',
                  branch: config.joinWriterBranch ?? 'C',
                  status: config.joinWriter === 'completed' ? 'completed' : 'running',
                  pendingRequestCount: 0,
                },
              }
        )
      );
      process.exit(0);
    }
    if (
      basename(process.argv[1]) === 'gh' &&
      args[0] === 'api' &&
      args[1] === 'repos/rafaeltab/wallpaperdb/git/ref/heads/main'
    ) {
      const sha = execFileSync(
        'git',
        ['-C', config.repository, 'ls-remote', '--heads', 'origin', 'refs/heads/main'],
        { encoding: 'utf8' }
      )
        .trim()
        .split(/\s/)[0];
      console.log(JSON.stringify({ object: { sha: config.authenticatedMain ?? sha } }));
      process.exit(0);
    }
    // The sync compares stacked pull requests; the join fixture answers from its repository.
    const comparison =
      config.join && basename(process.argv[1]) === 'gh' && args[0] === 'api'
        ? /\/compare\/([a-f0-9]{40})\.\.\.([a-f0-9]{40})$/.exec(args[1] ?? '')
        : null;
    if (comparison) {
      const [, base, tip] = comparison;
      let mergeBase: string | undefined;
      try {
        mergeBase = execFileSync('git', ['-C', config.repository, 'merge-base', base, tip], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
      } catch {
        // Commits this repository never fetched share no known history.
      }
      console.log(
        JSON.stringify({
          status: mergeBase === base ? 'ahead' : 'diverged',
          merge_base_commit: { sha: mergeBase ?? base },
        })
      );
      process.exit(0);
    }
    if (config.join && basename(process.argv[1]) === 'gh' && !syncQuery) {
      const statePath = joinStatePath;
      const state = readJoinState();
      const number = managedEdit
        ? Number(managedEdit[1])
        : args[0] === 'pr' && args[1] === 'list'
          ? Number(
              Object.entries(state.prs).find(
                ([, value]) =>
                  typeof value === 'object' &&
                  value !== null &&
                  'branch' in value &&
                  value.branch === args[args.indexOf('--head') + 1]
              )?.[0]
            )
          : Number(args[2]);
      const flag = (name: string) => args[args.indexOf(name) + 1];
      const git = (...values: string[]) =>
        execFileSync('git', ['-C', config.repository, ...values], { encoding: 'utf8' }).trim();
      const save = () => {
        const next = `${statePath}.${process.pid}.next`;
        writeFileSync(next, JSON.stringify(state));
        renameSync(next, statePath);
      };
      const stackAppend = args.find((arg) =>
        /^repos\/rafaeltab\/wallpaperdb\/stacks\/\d+\/add$/.test(arg)
      );
      const stackWrite =
        args.includes('POST') &&
        (args.includes('repos/rafaeltab/wallpaperdb/stacks') || stackAppend !== undefined);
      if (stackWrite && state.stackWriteFailure) {
        const failure = state.stackWriteFailure;
        if (failure !== 'always') delete state.stackWriteFailure;
        if (failure === 'land-parent') {
          state.prs['101'].state = 'MERGED';
          state.prs['102'].head = 'b'.repeat(40);
        }
        if (failure === 'concurrent-append') state.appendOnTopicStackRead = true;
        if (failure === 'land-parent' || failure === 'retarget-topic')
          state.prs['102'].base = 'main';
        save();
        process.exit(1);
      }
      let result = {};
      if (args[0] === 'issue' && args[1] === 'view')
        result = {
          number,
          state:
            config.issueStates?.[number] ??
            (state.closedIssues?.includes(number) ? 'CLOSED' : 'OPEN'),
          author:
            state.issueAuthors?.[number] === undefined
              ? { login: 'rafaeltab' }
              : state.issueAuthors[number],
          url: `https://github.com/rafaeltab/wallpaperdb/issues/${number}`,
          labels: [{ name: 'ready-for-agent' }],
          body: state.evidence + (state.issueBodyContext?.[number] ?? ''),
          comments: state.issueComments?.[number] ?? [],
        };
      else if (args[0] === 'issue' && args[1] === 'comment')
        state.evidence += `\n${flag('--body')}`;
      else if (
        args[0] === 'api' &&
        args[1] === 'graphql' &&
        args.some((arg) => arg.includes('query FactoryRebaseWrite'))
      ) {
        const value = (key: string) =>
          args.find((arg) => arg.startsWith(`${key}=`))?.slice(key.length + 1);
        const refHead = (ref: string) => git('ls-remote', '--heads', 'origin', ref).split(/\s/)[0];
        const pull = (pr: number) => {
          const item = state.prs[String(pr)];
          return item
            ? {
                number: pr,
                state: item.state ?? 'OPEN',
                isCrossRepository: false,
                headRefName: item.branch,
                headRefOid: refHead(`refs/heads/${item.branch}`),
                baseRefName: item.base,
              }
            : null;
        };
        const oid = refHead(value('qualified') ?? '');
        result = {
          data: {
            repository: {
              topic: pull(Number(value('topic'))),
              target: oid ? { target: { oid } } : null,
              ...(value('withDestination') === 'true'
                ? { destination: pull(Number(value('destination'))) }
                : {}),
            },
          },
        };
      } else if (
        args[0] === 'api' &&
        args[1] === 'graphql' &&
        args.some((arg) => arg.includes('query FactoryOldRebaseTarget'))
      ) {
        const pr = Number(args.find((arg) => arg.startsWith('number='))?.split('=')[1]);
        const item = state.prs[String(pr)];
        result = {
          data: {
            repository: {
              pullRequest: {
                number: pr,
                state: item.state ?? 'OPEN',
                headRefOid: git(
                  'ls-remote',
                  '--heads',
                  'origin',
                  `refs/heads/${item.branch}`
                ).split(/\s/)[0],
                baseRefName: item.base,
                baseRefOid: git('ls-remote', '--heads', 'origin', `refs/heads/${item.base}`).split(
                  /\s/
                )[0],
                timelineItems: {
                  pageInfo: { hasPreviousPage: false },
                  nodes: state.managedBaseChanges?.[String(pr)] ?? [],
                },
              },
            },
          },
        };
      } else if (args[0] === 'api' && args[1] === 'graphql')
        result = { data: { repository: { issue: { parent: { number: 571 } } } } };
      else if (args[0] === 'api' && args[1].includes('dependencies'))
        result = [
          state.blockers ?? [
            { number: 3, state: 'open' },
            { number: 4, state: 'open' },
          ],
        ];
      else if (args[0] === 'pr' && ['view', 'list'].includes(args[1])) {
        const requested = args.includes('--json') ? flag('--json')?.split(',') : undefined;
        const needs = (field: string) => !requested || requested.includes(field);
        const pullRequest = joinPullView(state, number, needs);
        result = requested
          ? Object.fromEntries(Object.entries(pullRequest).filter(([field]) => needs(field)))
          : pullRequest;
        if (args[1] === 'list') result = [result];
      } else if (managedEdit)
        state.prs[String(number)].base = args.find((value) => value.startsWith('base='))?.slice(5);
      else if (args[0] === 'pr' && args[1] === 'edit')
        state.prs[String(number)].base = flag('--base');
      else if (stackWrite && stackAppend) {
        const number = Number(stackAppend.split('/').at(-2));
        const existing = state.groups?.find((group: { number: number }) => group.number === number);
        if (!existing) throw new Error('Missing native stack to extend');
        existing.pull_requests.push(
          ...args
            .filter((value) => value.startsWith('pull_requests[]='))
            .map((value) => ({ number: Number(value.split('=')[1]) }))
        );
      } else if (stackWrite) {
        state.members = state.corruptGrouping
          ? []
          : args
              .filter((value) => value.startsWith('pull_requests[]='))
              .map(
                (value) => `https://github.com/rafaeltab/wallpaperdb/pull/${value.split('=')[1]}`
              );
        state.groups = state.members.length
          ? [
              {
                number: 900,
                pull_requests: state.members.map((url: string) => ({
                  number: Number(url.split('/').at(-1)),
                })),
              },
            ]
          : [];
      } else if (args[0] === 'api' && args.includes('POST')) {
        const path = args.find((value) => value.includes('/unstack'));
        const number = Number(requireProtocolInput(path, 'unstack request path').split('/').at(-2));
        if (state.groups)
          state.groups = state.groups.filter(
            (group: { number: number; pull_requests: { number: number }[] }) =>
              group.number !== number
          );
        else state.members = [];
      } else if (args[0] === 'api' && args[1].includes('/stacks')) {
        const requested = Number(args[1].match(/pull_request=(\d+)/)?.[1]);
        if (requested === 102 && state.appendOnTopicStackRead) {
          delete state.appendOnTopicStackRead;
          state.groups[0].pull_requests.push({ number: 102 });
          save();
        }
        const groups =
          state.groups ??
          (state.members.length
            ? [
                {
                  number: 9,
                  pull_requests: state.members.map((url: string) => ({
                    number: Number(url.split('/').at(-1)),
                  })),
                },
              ]
            : []);
        const membership = groups.filter(
          (group: { number: number; pull_requests: { number: number }[] }) =>
            group.pull_requests.some((pr: { number: number }) => pr.number === requested)
        );
        if (requested === 101 && Array.isArray(membership) && membership.length > 0)
          await hold('confirm-group');
        result = membership;
      }
      const boundary = stackWrite
        ? 'group'
        : managedEdit || (args[0] === 'pr' && args[1] === 'edit')
          ? 'base'
          : args[0] === 'issue' && args[1] === 'comment'
            ? 'evidence'
            : null;
      if (state.lose === boundary && boundary) {
        state.lose = null;
        if (boundary === 'group' && state.advancedTopicHead)
          state.prs['102'].head = state.advancedTopicHead;
        save();
        process.exit(1);
      }
      // Queries can overlap each other and metadata edits. They must not publish
      // their old snapshots over a completed edit or expose a truncated JSON file.
      if (boundary || (args[0] === 'api' && args.includes('POST'))) save();
      await hold(boundary);
      console.log(JSON.stringify(result));
      process.exit(0);
    }
    const mcpSend = args[0] === 'acp-mcp-call' && args[1] === 't3_thread_send';
    if (mcpSend) {
      const input = JSON.parse(args[2]);
      args.splice(0, args.length, 'thread', 'send', input.threadId, input.message);
    }
    const flag = (name: string) => args[args.indexOf(name) + 1];
    const reply = (value: unknown) => console.log(JSON.stringify(value));
    if (config.planning && basename(process.argv[1]) === 'gh' && args[0] !== 'pr') {
      if (args[1] === 'list') {
        reply(
          (
            config.planning.candidates ??
            config.planning.issues.map((i: { number: number }) => i.number)
          ).map((number: number) => ({
            number,
          }))
        );
      } else if (args[0] === 'api' && args[1] === 'graphql') {
        const query = args.join(' ');
        const projectIssue = (n: number) => {
          const item =
            config.planning.issues.find((i: { number: number }) => i.number === n) ??
            config.planning.context;
          if (!item) return null;
          const conn = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false } });
          return {
            ...item,
            parent:
              config.planning.foreignParent ??
              (config.planning.parent
                ? {
                    number: config.planning.parent,
                    url: `https://github.com/rafaeltab/wallpaperdb/issues/${config.planning.parent}`,
                  }
                : (item.parent ?? null)),
            labels: conn(item.labels),
            assignees: conn([]),
            comments: { totalCount: item.comments.length },
            projectItems: {
              ...conn(config.planning.projectItems ?? defaultProjectItems),
              pageInfo: { hasNextPage: config.planning.incompleteMetadata ?? false },
            },
            blockedBy: conn(
              (config.planning.blockers ?? []).map((b: { number: number; html_url?: string }) => ({
                number: b.number,
                url: b.html_url ?? `https://github.com/rafaeltab/wallpaperdb/issues/${b.number}`,
              }))
            ),
            closedByPullRequestsReferences: conn(config.planning.nativePulls?.[n] ?? []),
            timelineItems: conn([]),
          };
        };
        const allPulls = [
          ...(config.planning.openPulls ?? []),
          ...Object.values(config.planning.nativePulls ?? {}).flat(),
          ...(config.planning.openPullPages ?? []).flatMap(
            (p: { data: { repository: { pullRequests: { nodes: unknown[] } } } }) =>
              p.data.repository.pullRequests.nodes
          ),
        ];
        if (query.includes('projectV2(number:7)')) {
          if (config.planning.projectPages) {
            const itemType = query.includes('is:issue')
              ? 'ISSUE'
              : query.includes('is:pr')
                ? 'PULL_REQUEST'
                : undefined;
            if (itemType)
              for (const page of config.planning.projectPages) {
                const items = page.data.user.projectV2.items;
                items.nodes = items.nodes.filter(
                  (node: { type?: string }) => node.type === itemType
                );
              }
            reply(config.planning.projectPages);
            return 0;
          }
          const refs = [
            ...config.planning.issues.map(
              (i: { number: number; url: string; state: string; updatedAt?: string }) => ({
                ...i,
                __typename: 'Issue',
              })
            ),
            ...allPulls,
          ];
          const unique = new Map(
            refs.map((i: { number: number; __typename: string }) => [
              `${i.__typename}/${i.number}`,
              i,
            ])
          );
          const pages = config.planning.openPullPages;
          reply([
            {
              data: {
                ...(config.defaultBranch?.tip
                  ? {
                      repository: {
                        defaultBranchRef: {
                          name: config.defaultBranch.name ?? 'main',
                          target: { oid: config.defaultBranch.tip },
                        },
                      },
                    }
                  : {}),
                user: {
                  projectV2: {
                    id: 'P7',
                    items: {
                      nodes: [...unique.values()].map(
                        (value: { number: number; __typename: string; updatedAt?: string }) => {
                          return {
                            id: `${value.__typename}/${value.number}`,
                            updatedAt: value.updatedAt ?? '2026-11-13T00:00:00Z',
                            isArchived: false,
                            content: {
                              ...value,
                              updatedAt: value.updatedAt ?? '2026-11-13T00:00:00Z',
                            },
                          };
                        }
                      ),
                      pageInfo: {
                        hasNextPage:
                          pages?.at(-1)?.data.repository.pullRequests.pageInfo.hasNextPage ?? false,
                        endCursor: null,
                      },
                    },
                  },
                },
              },
            },
          ]);
        } else if (/[ip]\d+:(?:issue|pullRequest)\(number:/.test(query)) {
          const values: Record<string, unknown> = {};
          for (const match of query.matchAll(/([ip]\d+):(issue|pullRequest)\(number:(\d+)\)/g)) {
            const n = Number(match[3]);
            values[match[1]] =
              match[2] === 'issue'
                ? projectIssue(n)
                : (config.planning.hydratedPulls?.[n] ??
                  allPulls.find((p: { number: number }) => p.number === n) ??
                  null);
          }
          reply({ data: { repository: values } });
        } else if (args.join(' ').includes('pullRequests(first:100,states:OPEN'))
          reply(
            config.planning.openPullPages ?? [
              {
                data: {
                  repository: {
                    pullRequests: {
                      nodes: config.planning.openPulls ?? [],
                      pageInfo: { hasNextPage: false, endCursor: null },
                    },
                  },
                },
              },
            ]
          );
        else if (/pullRequest\(number:\d+\)/.test(args.join(' '))) {
          const n = Number(matchProtocol(args.join(' '), /pullRequest\(number:(\d+)\)/)[1]);
          const pr =
            config.planning.hydratedPulls?.[n] ??
            [
              ...(config.planning.openPulls ?? []),
              ...Object.values(config.planning.nativePulls ?? {}).flat(),
            ].find((pr: { number: number }) => pr.number === n);
          reply({ data: { repository: { pullRequest: pr ?? null } } });
        } else if (args.join(' ').includes('c0:node(id:')) {
          const values: Record<string, { isRequired: boolean } | null> = {};
          for (const match of args.join(' ').matchAll(/(c\d+):node\(id:"([^"]+)"/g))
            values[match[1]] =
              typeof config.planning.requiredChecks?.[match[2]] === 'boolean'
                ? { isRequired: config.planning.requiredChecks[match[2]] }
                : null;
          reply({ data: values });
        } else if (args.join(' ').includes('issues(first:100,states:OPEN')) {
          const conn = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false } });
          const nodes = config.planning.issues.map(
            (issue: { parent?: unknown; labels: unknown[]; comments: unknown[] }) => ({
              ...issue,
              parent: issue.parent ?? null,
              labels: conn(issue.labels),
              assignees: conn([]),
              comments: { totalCount: issue.comments.length },
              projectItems: conn(config.planning.projectItems ?? defaultProjectItems),
            })
          );
          reply([
            {
              data: {
                repository: {
                  issues: { nodes, pageInfo: { hasNextPage: false, endCursor: null } },
                },
              },
            },
          ]);
        } else {
          const n = Number(args.join(' ').match(/issue\(number:(\d+)\)/)?.[1]);
          const issue =
            config.planning.issues.find((i: { number: number }) => i.number === n) ??
            config.planning.context;
          const conn = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false } });
          reply({
            data: {
              repository: {
                issue: {
                  ...issue,
                  parent:
                    config.planning.foreignParent ??
                    (config.planning.parent
                      ? {
                          number: config.planning.parent,
                          url: `https://github.com/rafaeltab/wallpaperdb/issues/${config.planning.parent}`,
                        }
                      : null),
                  labels: conn(issue.labels),
                  assignees: conn([]),
                  comments: { totalCount: issue.comments.length },
                  projectItems: {
                    ...conn(config.planning.projectItems ?? defaultProjectItems),
                    pageInfo: { hasNextPage: config.planning.incompleteMetadata ?? false },
                  },
                  closedByPullRequestsReferences: conn(config.planning.nativePulls?.[n] ?? []),
                  timelineItems: conn([]),
                },
              },
            },
          });
        }
      } else if (args[0] === 'api')
        reply([
          (config.planning.blockers ?? []).map((b: { number: number }) => ({
            html_url: `https://github.com/rafaeltab/wallpaperdb/issues/${b.number}`,
            ...b,
          })),
        ]);
      else {
        reply(
          config.planning.issues.find((i: { number: number }) => i.number === Number(args[2])) ??
            config.planning.context
        );
      }
    } else if (
      config.planner &&
      args[1] === 'start' &&
      !args.includes('--help') &&
      !args.includes('--worktree')
    ) {
      const prompt = args[3] === '-' ? readFileSync(0, 'utf8') : args[3];
      if (prompt.length > 120000 || config.planner.rejectStart) {
        console.error(JSON.stringify({ code: -32602, message: 'message: maximum length 120000' }));
        process.exit(1);
      }
      const request = JSON.parse(prompt.split('Request: ')[1].split('\n')[0]);
      writeFileSync(
        join(config.directory, 'planner.json'),
        JSON.stringify({
          ...request,
          options: args.includes('--execution-options')
            ? JSON.parse(flag('--execution-options'))
            : [],
          runtimeMode: args.includes('--permission-level')
            ? flag('--permission-level') || 'full-access'
            : 'full-access',
          prompt,
          providerInstanceId: flag('--provider'),
          model: flag('--model'),
        })
      );
      writeFileSync(join(config.directory, 'planner-settled'), 'false');
      writeFileSync(join(config.directory, 'planner-interrupted'), 'false');
      if (config.planner.lostStart) process.exit(1);
      reply({ threadId: 'planner-thread', projectId: 'project-id', runId: 'planner-run' });
    } else if (config.planner && args[1] === 'show' && args[2] === 'planner-thread') {
      await hold('planner-observation');
      const { requestId, model, providerInstanceId } = JSON.parse(
        readFileSync(join(config.directory, 'planner.json'), 'utf8')
      );
      reply({
        thread: {
          threadId: 'planner-thread',
          latestRunId: config.planner.runId ?? 'planner-run',
          status:
            config.planner.interruptCompletes &&
            readFileSync(join(config.directory, 'planner-interrupted'), 'utf8') === 'true'
              ? 'interrupted'
              : (config.planner.status ?? 'completed'),
          settled:
            existsSync(join(config.directory, 'planner-settled')) &&
            readFileSync(join(config.directory, 'planner-settled'), 'utf8') === 'true',
          providerInstanceId: config.planner.reportedProvider ?? providerInstanceId ?? 'codex',
          model: model ?? 'gpt-6.1-sol',
        },
        messages: [
          {
            role: config.planner.role ?? 'assistant',
            runId: 'planner-run',
            text: config.planner.malformed
              ? '{}'
              : JSON.stringify({
                  requestId: config.planner.responseRequestId ?? requestId,
                  ...config.planner.proposal,
                }),
          },
        ],
      });
    } else if (basename(process.argv[1]) === 'gh') {
      if (config.githubMalformed) console.log('{}');
      else if (args[0] === 'api')
        reply(args[1]?.includes('/actions/runs/') ? config.jobs : [config.blockers ?? []]);
      else if (args[0] === 'pr' && args[1] === 'list') {
        const prs =
          config.prs ??
          (existsSync(join(config.directory, 'pr.json'))
            ? [JSON.parse(readFileSync(join(config.directory, 'pr.json'), 'utf8'))]
            : []);
        reply(
          config.respectPRFilters
            ? prs.filter(
                (pr: { headRefName: string; baseRefName: string }) =>
                  pr.headRefName === args[args.indexOf('--head') + 1] &&
                  (!args.includes('--base') || pr.baseRefName === args[args.indexOf('--base') + 1])
              )
            : prs
        );
      } else if (
        args[0] === 'pr' &&
        args[1] === 'view' &&
        args.some((arg) => arg.startsWith('url,headRefName,baseRefName,headRefOid')) &&
        config.prs
      ) {
        const url = `https://github.com/rafaeltab/wallpaperdb/pull/${args[2]}`;
        const pr = config.prs.find((candidate: { url: string }) => candidate.url === url);
        if (!pr) throw new Error('No matching PR');
        reply(pr);
      } else if (
        args[0] === 'pr' &&
        args[1] === 'view' &&
        args.includes('url,headRefOid,headRefName,baseRefName,baseRefOid,state') &&
        (config.prs?.length || existsSync(join(config.directory, 'pr.json')))
      )
        reply(
          config.prs?.[0] ?? JSON.parse(readFileSync(join(config.directory, 'pr.json'), 'utf8'))
        );
      else if (args[0] === 'pr')
        reply({
          baseRefName: 'main',
          baseRefOid: config.base ?? 'a'.repeat(40),
          headRefOid: config.prerequisiteHeads?.[args[2]] ?? config.prHead ?? 'a'.repeat(40),
          state: 'OPEN',
          url: `https://github.com/rafaeltab/wallpaperdb/pull/${args[2]}`,
          headRefName: `factory/pr-${args[2]}`,
          mergeable: 'MERGEABLE',
          statusCheckRollup: ['Build, Lint, and Test', 'E2E Tests', 'Container E2E Tests'].map(
            (name: string) => ({
              name,
              status: 'COMPLETED',
              conclusion: config.prerequisiteCI ?? 'SUCCESS',
            })
          ),
        });
      else
        reply({
          number: Number(args[2]),
          title: config.issueTitle ?? 'Controlled issue',
          state: config.issueStates?.[args[2]] ?? 'OPEN',
          author: { login: 'rafaeltab' },
          url: `https://github.com/rafaeltab/wallpaperdb/issues/${args[2]}`,
          body:
            config.body ??
            Object.entries(config.prerequisiteHeads ?? { 591: config.prHead })
              .filter(([, sha]) => sha)
              .map(([pr, sha]) => `https://github.com/rafaeltab/wallpaperdb/pull/${pr} ${sha}`)
              .join('\n'),
          labels: [{ name: 'ready-for-agent' }],
        });
    } else if (args[0] === 'acp-mcp-call') {
      if (args[1] === 'list_thread_pull_requests') {
        const input = JSON.parse(args[2]);
        if (config.watcherPages) {
          reply(config.watcherPages[input.cursor ?? 'first']);
          process.exit(0);
        }
        if (config.watcherReplies?.[input.threadId]) {
          reply(config.watcherReplies[input.threadId]);
          process.exit(0);
        }
        reply(config.associationReply ?? { structuredContent: { pullRequests: [] } });
        process.exit(0);
      }
      if (args[1] === 't3_thread_read' && JSON.parse(args[2]).threadId === 'planner-thread') {
        reply({
          structuredContent: {
            thread: {
              threadId: 'planner-thread',
              latestRunId: config.planner.runId ?? 'planner-run',
            },
            recentRuns: [
              {
                runId: config.planner.runId ?? 'planner-run',
                completedAt: config.planner.completedAt ?? null,
              },
            ],
          },
        });
        process.exit(0);
      }
      if (config.mcpReply) {
        reply(config.mcpReply);
        process.exit(0);
      }
      if (config.activityPages && JSON.parse(args[2]).limit !== 1) {
        const position = JSON.parse(args[2]).afterPosition;
        reply({
          structuredContent: config.activityPages[position === undefined ? 0 : position + 1],
        });
        process.exit(0);
      }
      if (args[1] === 't3_thread_interrupt')
        reply({ structuredContent: { status: 'interrupt_requested', threadId: 'thread-live' } });
      else {
        const input = JSON.parse(args[2]);
        const path = join(
          config.directory,
          config.parallel ? `resource-${input.threadId.replaceAll('/', '-')}.json` : 'resource.json'
        );
        const resourceExists = existsSync(path);
        const resource = resourceExists ? JSON.parse(readFileSync(path, 'utf8')) : {};
        const ordinalMarker = join(config.directory, 'ordinal-omitted');
        const omitOrdinal =
          config.omitFirstOrdinal && input.limit === 1 && !existsSync(ordinalMarker);
        if (omitOrdinal) writeFileSync(ordinalMarker, '');
        reply({
          structuredContent: {
            thread: {
              activeRunId: null,
              pendingRequestCount: 0,
              pendingBackgroundTasks: [],
              ...resource,
              blockedOnThreadWait:
                config.waitingForGithub === true && resource.stage === 'babysitting',
              ...config.overrides,
              status: stageHeld(resource)
                ? 'running'
                : (config.overrides?.status ?? resource.status ?? 'completed'),
              pullRequests: (config.overrides?.pullRequests ?? []).map((pr: object) => ({
                watching: false,
                ...pr,
              })),
              ...(config.omitActivityPullRequests ? { pullRequests: undefined } : {}),
              ...(config.descendantSnapshots?.[input.threadId] ?? {}),
              threadId: input.threadId,
              latestRunId:
                config.overrides?.latestRunId ?? (resourceExists ? resource.latestRunId : null),
            },
            recentRuns:
              omitOrdinal || !resourceExists
                ? []
                : (
                    config.recentRuns ?? [
                      {
                        runId: config.overrides?.latestRunId ?? resource.latestRunId,
                        ordinal: config.overrides?.runCount ?? resource.runCount,
                        startedAt: null,
                      },
                    ]
                  ).slice(0, input.runLimit),
            items: config.descendantActivity?.[input.threadId] ?? config.activity ?? [],
            hasMore: false,
            nextPosition: null,
          },
        });
      }
    } else if (args.includes('--help'))
      console.log(`--worktree --model${config.idempotency ? ' --client-request-id' : ''}`);
    else if (args[1] === 'start') {
      if (config.unavailableStart) throw new Error('Controlled unavailable launch response');
      if (
        !(
          (flag('--provider') === 'codex' &&
            ['gpt-6.1-sol', 'gpt-6.2-sol'].includes(flag('--model'))) ||
          (flag('--provider') === 'claudeAgent' && flag('--model') === 'claude-opus-5-5') ||
          (flag('--provider') === 'antigravity' && flag('--model') === 'gemini-4-neon')
        ) ||
        args[2] !== 'project-id'
      )
        process.exit(3);
      const worktree = join(
        config.directory,
        config.parallel ? `worker-${flag('--branch').replaceAll('/', '-')}` : 'worker'
      );
      execFileSync(
        'git',
        ['worktree', 'add', '-b', flag('--branch'), worktree, flag('--worktree')],
        {
          cwd: config.repository,
          stdio: 'pipe',
        }
      );
      publishResource(
        join(
          config.directory,
          config.parallel
            ? `resource-${flag('--branch').replaceAll('/', '-')}.json`
            : 'resource.json'
        ),
        {
          instructions: [{ role: 'user', text: args[3] }],
          issue: args[3].match(/issues\/(\d+)/)?.[1],
          threadId: config.parallel ? flag('--branch') : 'thread-live',
          projectId: 'project-id',
          title: flag('--title'),
          providerInstanceId: flag('--provider'),
          model: flag('--model') || 'gpt-6.1-sol',
          options: args.includes('--execution-options')
            ? JSON.parse(flag('--execution-options'))
            : [],
          runtimeMode: args.includes('--permission-level')
            ? flag('--permission-level') || 'full-access'
            : 'full-access',
          branch: flag('--branch'),
          worktreePath: worktree,
          status: config.complete ? 'completed' : 'running',
          latestRunId: 'run-1',
          runCount: 1,
          pendingRequestCount: 0,
          pullRequests: [],
        }
      );
      if (config.lost) process.exit(1);
      reply({
        threadId: config.parallel ? flag('--branch') : 'thread-live',
        projectId: 'project-id',
        runId: 'run-1',
      });
    } else if (args[1] === 'send') {
      const path = join(
        config.directory,
        config.parallel ? `resource-${args[2].replaceAll('/', '-')}.json` : 'resource.json'
      );
      const resource = JSON.parse(readFileSync(path, 'utf8'));
      const index = Number(matchProtocol(args[3], /Stage (\d+) of factory/)[1]);
      resource.runCount = Math.max(resource.runCount, config.overrides?.runCount ?? 0) + 1;
      resource.instructions = [...(resource.instructions ?? []), { role: 'user', text: args[3] }];
      resource.stageIndex = index;
      resource.stage = args[3].includes('$babysit-pr')
        ? 'babysitting'
        : args[3].includes('$review-loop')
          ? 'review'
          : args[3].includes('$implement')
            ? 'implementation'
            : 'publication';
      resource.latestRunId = `run-${resource.runCount}`;
      resource.status = config.complete ? 'completed' : 'running';
      if (resource.stage === 'publication') {
        const pr = existsSync(join(config.directory, 'pr.json'))
          ? JSON.parse(readFileSync(join(config.directory, 'pr.json'), 'utf8'))
          : {
              url: 'https://github.com/rafaeltab/wallpaperdb/pull/999',
              headRefName: resource.branch,
              baseRefName: 'main',
              headRefOid: config.base,
              baseRefOid: config.base,
              state: 'OPEN',
              isDraft: false,
              mergeable: 'MERGEABLE',
              statusCheckRollup: ['Build, Lint, and Test', 'E2E Tests', 'Container E2E Tests'].map(
                (name: string) => ({ name, status: 'COMPLETED', conclusion: 'SUCCESS' })
              ),
            };
        if (!existsSync(join(config.directory, 'pr.json')))
          writeFileSync(join(config.directory, 'pr.json'), JSON.stringify(pr));
        resource.pullRequests = [{ url: pr.url }];
      }
      // A send can be acknowledged before the provider publishes the new run.
      const observationPath =
        resource.latestRunId === config.deferObservationOfRun
          ? `${path}.pending-observation`
          : path;
      publishResource(observationPath, resource);
      if (config.lostSend || (config.lostPublication && index === 2)) process.exit(1);
      const sent = { threadId: resource.threadId, runId: resource.latestRunId };
      reply(mcpSend ? { structuredContent: sent } : sent);
    } else {
      if (['list', 'show'].includes(args[1]) && config.delayObserve) {
        writeFileSync(
          join(
            config.directory,
            environment.FACTORY_WS_FIXTURE ? 'observing-websocket' : 'observing.pid'
          ),
          environment.FACTORY_WS_FIXTURE ? 'held' : String(process.pid)
        );
        const { setTimeout: delay } = await import('node:timers/promises');
        // biome-ignore lint/plugin/noTestSetTimeout: abortable observation hold stimulus in standalone child CLI fixture
        await delay(30000, undefined, { signal });
      }
      const parallelResources = config.parallel
        ? readdirSync(config.directory)
            .filter((name: string) => name.startsWith('resource-') && name.endsWith('.json'))
            .map((name: string) => JSON.parse(readFileSync(join(config.directory, name), 'utf8')))
        : [];
      const resource = config.parallel
        ? parallelResources.find((item) => item.threadId === args[2])
        : existsSync(join(config.directory, 'resource.json'))
          ? JSON.parse(readFileSync(join(config.directory, 'resource.json'), 'utf8'))
          : null;
      if (resource && args[1] === 'show') Object.assign(resource, config.overrides);
      if (config.malformed) console.log('{broken');
      else if (args[1] === 'list')
        reply(
          config.omitThreadList
            ? []
            : config.parallel
              ? parallelResources
              : resource
                ? config.duplicate
                  ? [resource, resource]
                  : [resource]
                : []
        );
      else if (args[1] === 'show')
        reply({
          thread: resource
            ? {
                ...resource,
                ...config.overrides,
                ...(args[args.indexOf('--messages') + 1] === '1000' ? config.historyOverrides : {}),
                ...(stageHeld(resource) ? { status: 'running' } : {}),
                ...(config.omitTranscriptPullRequests ? { pullRequests: undefined } : {}),
              }
            : null,
          messages: config.messages
            ? [
                ...(config.omitInstructionHistory ? [] : (resource?.instructions ?? [])),
                ...config.messages,
              ]
            : (((config.holdPublication && resource?.stage === 'publication') ||
              (config.holdReview && resource?.stage === 'review')
                ? []
                : config.messages) ??
              (config.complete && resource
                ? [
                    ...(resource.instructions ?? []),
                    {
                      role: 'assistant',
                      runId: resource.latestRunId,
                      text: JSON.stringify({
                        version: 1,
                        kind: 'state',
                        jobId:
                          resource.title.match(/\[factory:(.*)\]$/)?.[1] ?? resource.title.slice(8),
                        implemented: resource.issue ?? '577',
                        base: config.base,
                        checked: config.base,
                        ...(resource.stage !== 'implementation' && resource.stage
                          ? { reviewed: config.base }
                          : {}),
                        ...(['publication', 'babysitting'].includes(resource.stage)
                          ? { published: config.base }
                          : {}),
                        checks: {
                          format: true,
                          lint: true,
                          tests: true,
                          coverage: true,
                          crap: true,
                        },
                      }),
                    },
                  ]
                : null) ?? [{ text: '<TASK>COMPLETE</TASK>', role: 'user' }]),
        });
    }
    return 0;
  } catch (error) {
    if (error instanceof ProtocolExit) return error.code;
    throw error;
  }
}

if (nodeProcess.argv[1] && import.meta.url === pathToFileURL(nodeProcess.argv[1]).href) {
  const argv = [
    nodeProcess.argv[0],
    basename(nodeProcess.argv[1], '.mjs'),
    ...nodeProcess.argv.slice(2),
  ];
  nodeProcess.exitCode = await runProtocol(nodeProcess.env, argv, console);
}
