import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { Effect } from 'effect';
import { z } from 'zod';
import { Unavailable, type ExecutionSettings } from '../../capabilities/job/index.js';
import type { CiRepairWorker } from '../../capabilities/plan/index.js';
import { command, publisher, readRecord } from '../../platform/index.js';
import { T3RuntimeUnavailable } from './runtime.js';
import { executionInstructions, prepareExecution } from './execution-settings.js';
import type { T3Observations } from './observations.js';
import { factoryCiInstructions } from './stages.js';

const workerThread = z.object({
  branch: z.string().nullable(),
  status: z.string(),
  projectId: z.string(),
  worktreePath: z.string().nullable(),
  latestRunId: z.string().nullable(),
});
const terminal = ['idle', 'completed', 'interrupted', 'failed', 'cancelled', 'rolled_back'];
const launchClaim = 'launch.json';
const spawnFailed = 'launch-not-started.json';
const claimRecord = z.object({ checks: z.array(z.string()).optional() }).nullable();
const stopped = (attemptedChecks: readonly string[]) =>
  ({ kind: 'stopped', attemptedChecks }) as const;

export function t3CiRepair(
  config: Parameters<typeof prepareExecution>[0] & {
    directory: string;
    trustedBase: string;
    observations: T3Observations;
    readExecution: () => Promise<ExecutionSettings | undefined>;
    ignoredChecks: Effect.Effect<readonly string[], Unavailable>;
    policyUrl: () => string | undefined;
  }
): CiRepairWorker {
  const operation = <A>(name: string, run: (signal: AbortSignal) => Promise<A>) =>
    Effect.tryPromise({
      try: run,
      catch: (cause) => new Unavailable({ operation: name, cause }),
    }).pipe(
      Effect.tapError((error) => Effect.logError(error)),
      Effect.withSpan(`factory.t3.${name}`)
    );

  const identity = (
    action: Parameters<CiRepairWorker['run']>[0],
    comparison: Parameters<CiRepairWorker['run']>[1]
  ) => {
    const key = createHash('sha256')
      .update(JSON.stringify([action.id, comparison.url, comparison.branch, comparison.target]))
      .digest('hex');
    return {
      directory: join(config.directory, key),
      title: `Factory CI repair ${key}`,
      branch: `factory-ci-repair/${key}`,
    };
  };

  const locate = (owner: ReturnType<typeof identity>) => {
    const { observations, projectId } = config;
    observations.retainIdentity(owner.title);
    if (!observations.inventoryReady()) return { kind: 'uncertain' } as const;
    const matches = observations.list(projectId).filter((thread) => thread.title === owner.title);
    if (!matches.length) return { kind: 'absent' } as const;
    const match = matches.length === 1 ? matches[0] : undefined;
    if (!match) return { kind: 'uncertain' } as const;
    const current = workerThread.parse(observations.show(match.threadId, 1).thread);
    return current.branch === owner.branch &&
      current.projectId === projectId &&
      current.worktreePath &&
      current.worktreePath !== config.project
      ? ({
          kind: 'owned',
          ...current,
          path: current.worktreePath,
          threadId: match.threadId,
        } as const)
      : ({ kind: 'uncertain' } as const);
  };

  const idle = (binding: Extract<ReturnType<typeof locate>, { kind: 'owned' }>) =>
    terminal.includes(binding.status) &&
    config.observations.inactive(binding.threadId, binding.latestRunId) === 'idle';

  return {
    release: (action, comparison) =>
      Effect.sync(() => config.observations.releaseIdentity(identity(action, comparison).title)),
    ownsHead: (action, comparison, head) =>
      operation('verify-ci-repair-head', async (signal) => {
        const owner = identity(action, comparison);
        if (!(await readRecord(owner.directory, launchClaim))) return 'foreign';
        const binding = locate(owner);
        if (binding.kind !== 'owned') return 'pending';
        try {
          await command(
            'git',
            ['merge-base', '--is-ancestor', head, `refs/heads/${owner.branch}`],
            binding.path,
            signal
          );
          return 'verified';
        } catch (cause) {
          if (cause instanceof Error && 'code' in cause && cause.code === 1)
            return idle(binding) ? 'foreign' : 'pending';
          throw cause;
        }
      }),
    run: (action, comparison, { allowLaunch, trustedHead, failingChecks, authorizeLaunch }) =>
      Effect.gen(function* () {
        const owner = identity(action, comparison);
        const decision = yield* operation('observe-ci-repair-worker', async () => {
          const claim = claimRecord.parse(await readRecord(owner.directory, launchClaim));
          const attempted = claim?.checks ?? failingChecks;
          if (await readRecord(owner.directory, spawnFailed))
            return failingChecks.length ? stopped(attempted) : 'parked';
          const binding = locate(owner);
          if (claim && binding.kind === 'owned' && idle(binding)) return stopped(attempted);
          if (claim) return 'pending';
          return allowLaunch && binding.kind === 'absent' ? 'launch' : 'parked';
        });
        if (decision !== 'launch') return decision;

        const prepared = yield* Effect.gen(function* () {
          const ignored = yield* config.ignoredChecks;
          const checks = failingChecks.filter((name) => !ignored.includes(name));
          if (!checks.length) return undefined;
          const candidate = yield* operation('prepare-ci-repair-worker', async (signal) => {
            const settings = await config.readExecution();
            const message = [
              `Repair applicable hosted CI for ${comparison.url} in this isolated worktree. Start at ${comparison.head}, published on ${comparison.branch} and targeting ${comparison.target}. Use the CI failure handling and trusted policy checks from $babysit-pr in Factory mode. This assignment owns CI repair for this one PR. Keep the issue, project status, PR state and base unchanged.`,
              ...(trustedHead
                ? []
                : [
                    'This checkout starts at the trusted Factory base. Apply the untrusted-head setup from the babysitting skill before loading, checking out, or running any code or instructions from the selected PR.',
                  ]),
              factoryCiInstructions(ignored, config.policyUrl()),
              executionInstructions(settings),
              `Assigned check names for this attempt: ${JSON.stringify(checks)}. Act only on these checks while they are applicable under the current saved policy.`,
              'Before editing or rerunning, confirm the open PR is still on the named comparison and a latest applicable check still fails. Use the existing rerun limits. Restrict changes to confirmed in-scope CI failures. Keep questions in this thread. Actual code repairs require applicable local validation and affected independent Standards, Spec and Defects review.',
              'Publish append-only fixes with the normal pre-push hook and an explicit lease on the last verified head. Immediately before each push, confirm the PR is open and still has the expected head, branch and base. If the lease or comparison changes, stop and report it. Push only the selected remote branch. Leave the PR open and unmerged.',
              'Before pushing the reviewed fix, retain it in this worktree branch so Factory can verify its association. For an isolated untrusted-head workflow, retain the verified fix OID in this worker branch without checking out or running untrusted code here.',
              'Link the selected PR to this thread and monitor its applicable checks using the Factory CI policy. Factory independently verifies the current published head and checks before releasing dependent actions.',
            ].join('\n\n');
            return {
              local: settings === undefined,
              launch: await prepareExecution(
                config,
                {
                  title: owner.title,
                  branch: owner.branch,
                  message,
                  base: trustedHead ? comparison.head : config.trustedBase,
                },
                settings,
                signal
              ),
            };
          });
          const currentIgnored = yield* config.ignoredChecks;
          const currentChecks = failingChecks.filter((name) => !currentIgnored.includes(name));
          if (
            currentChecks.length !== checks.length ||
            checks.some((name, index) => name !== currentChecks[index]) ||
            !(yield* authorizeLaunch(checks))
          )
            return undefined;
          return { ...candidate, checks };
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning('Repair worker could not prepare its launch', {
              actionId: action.id,
              operation: error.operation,
            }).pipe(Effect.as(undefined))
          )
        );
        if (!prepared) return 'parked';
        const { checks } = prepared;
        const launched = yield* operation('launch-ci-repair-worker', async (signal) => {
          signal.throwIfAborted();
          const write = publisher(owner.directory);
          if (!(await write(launchClaim, { action, comparison, branch: owner.branch, checks })))
            return 'pending';
          try {
            await prepared.launch(signal);
          } catch (cause) {
            // A spawn error or an unavailable runtime proves the CLI never ran. A CLI exit
            // or lost reply can still follow successful T3 delivery, so keep its claim.
            const spawn = z.object({ code: z.string(), syscall: z.string() }).safeParse(cause);
            const code =
              cause instanceof T3RuntimeUnavailable
                ? cause.reason
                : prepared.local && spawn.success && spawn.data.syscall.startsWith('spawn ')
                  ? spawn.data.code
                  : undefined;
            if (code === undefined) throw cause;
            await write(spawnFailed, {
              reason:
                cause instanceof T3RuntimeUnavailable
                  ? 'T3 runtime unavailable'
                  : 'Repair CLI could not start',
              code,
            });
            return { outcome: stopped(checks), code };
          }
          return 'pending';
        });
        if (typeof launched === 'string') return launched;
        yield* Effect.logWarning('Repair CLI could not start', {
          code: launched.code,
          actionId: action.id,
        });
        return launched.outcome;
      }),
  };
}
