import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { Effect } from 'effect';
import { z } from 'zod';
import { Unavailable, type ExecutionSettings } from '../../capabilities/job/index.js';
import type { CiRepair } from '../../capabilities/plan/index.js';
import { publisher, readRecord } from '../../platform/index.js';
import { executionInstructions, prepareExecution } from './execution-settings.js';
import type { T3Observations } from './observations.js';
import { factoryCiInstructions } from './stages.js';

function workerKey(
  action: Parameters<CiRepair['run']>[0],
  comparison: Parameters<CiRepair['run']>[1]
) {
  return createHash('sha256')
    .update(JSON.stringify([action.id, comparison.url, comparison.branch, comparison.target]))
    .digest('hex');
}
const workerTitle = (key: string) => `Factory CI repair ${key}`;

export function t3CiRepair(
  config: Parameters<typeof prepareExecution>[0] & {
    directory: string;
    trustedBase: string;
    observations: T3Observations;
    readExecution: () => Promise<ExecutionSettings | undefined>;
    ignoredChecks: Effect.Effect<readonly string[], Unavailable>;
    policyUrl: () => string | undefined;
  }
) {
  return {
    release: (...args: Parameters<CiRepair['run']>) =>
      Effect.sync(() => config.observations.releaseIdentity(workerTitle(workerKey(...args)))),
    run: (
      action: Parameters<CiRepair['run']>[0],
      comparison: Parameters<CiRepair['run']>[1],
      { allowLaunch, trustedHead }: { allowLaunch: boolean; trustedHead: boolean }
    ): ReturnType<CiRepair['run']> =>
      Effect.gen(function* () {
        const ignored = yield* config.ignoredChecks;
        return yield* Effect.tryPromise({
          try: async (signal) => {
            const key = workerKey(action, comparison);
            const directory = join(config.directory, key);
            const title = workerTitle(key);
            const branch = `factory-ci-repair/${key}`;
            const owner = 'launch.json';
            config.observations.retainIdentity(title);
            if (!config.observations.inventoryReady()) return 'pending';
            const matches = config.observations
              .list(config.projectId)
              .filter((thread) => thread.title === title);
            const claim = await readRecord(directory, owner);
            const match = matches.length === 1 ? matches[0] : undefined;
            if (claim && match) {
              const worker = z
                .object({
                  branch: z.string().nullable(),
                  status: z.string(),
                  latestRunId: z.string().nullable(),
                })
                .parse(config.observations.show(match.threadId, 1).thread);
              if (
                worker.branch === branch &&
                ['cancelled', 'failed', 'rolled_back'].includes(worker.status) &&
                config.observations.inactive(match.threadId, worker.latestRunId) === 'idle'
              )
                return 'stopped';
            }
            if (!allowLaunch || matches.length || claim) return 'pending';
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
              'Before editing or rerunning, confirm the open PR is still on the named comparison and a latest applicable check still fails. Use the existing rerun limits. Restrict changes to confirmed in-scope CI failures. Keep questions in this thread. Actual code repairs require applicable local validation and affected independent Standards, Spec and Defects review.',
              'Publish append-only fixes with the normal pre-push hook and an explicit lease on the last verified head. Immediately before each push, confirm the PR is open and still has the expected head, branch and base. If the lease or comparison changes, stop and report it. Push only the selected remote branch. Leave the PR open and unmerged.',
              'Link the selected PR to this thread and monitor its applicable checks using the Factory CI policy. Factory independently verifies the current published head and checks before releasing dependent actions.',
            ].join('\n\n');
            const launch = await prepareExecution(
              config,
              { title, message, base: trustedHead ? comparison.head : config.trustedBase, branch },
              settings,
              signal
            );
            signal.throwIfAborted();
            if (await publisher(directory)(owner, { action, comparison, branch })) await launch();
            return 'pending';
          },
          catch: (cause) => new Unavailable({ operation: 'run-managed-ci-repair', cause }),
        });
      }).pipe(
        Effect.tapError((error) => Effect.logError(error)),
        Effect.withSpan('factory.t3.ci-repair')
      ),
  };
}
