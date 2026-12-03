import { Effect } from 'effect';
import { z } from 'zod';
import {
  comparisonChanged,
  matchesRebasedPull,
  type PublishedRebase,
} from '../../capabilities/rebase/index.js';
import { type Issues, type ObserveAdmission, Unavailable } from '../../capabilities/job/index.js';
import { contextualPromise as githubPromise, runInContext } from './context.js';
import { command } from '../../platform/index.js';
import { type JoinConfiguration, prerequisiteJoin } from './joins.js';
import { prerequisiteReadiness, type VerifiedPrerequisite } from './prerequisites.js';
import { dependencyHandback, readNativeBlockers } from './handback.js';
import { publication } from './publication.js';

const issueSchema = z.object({
  number: z.number().int(),
  state: z.enum(['OPEN', 'CLOSED']),
  author: z.object({ login: z.string() }),
  url: z.string().url(),
  body: z.string(),
  title: z.string().optional(),
  labels: z.array(z.object({ name: z.string() })),
});
/** Verified prerequisites are operator assertions of acceptance/review/CI readiness
 * at a pinned commit. Live PR head and ancestry are checked before using them. */
export function githubIssues(
  config: {
    project: string;
    read?: (args: string[], signal?: AbortSignal) => Promise<unknown>;
    base: string;
    ignoredCiChecks?: Effect.Effect<readonly string[], Unavailable>;
    prerequisiteCi?: Parameters<typeof prerequisiteReadiness>[0]['prerequisiteCi'];
    recordCiFailure?: Parameters<typeof prerequisiteReadiness>[0]['recordCiFailure'];
    selection?: { readonly included: readonly number[]; readonly explicit?: boolean };
    joins?: JoinConfiguration;
    prBase?: string;
    prerequisites: readonly VerifiedPrerequisite[];
    managedRebases?: Effect.Effect<readonly PublishedRebase[], Unavailable>;
    readyPrerequisites?: (
      issues?: readonly number[],
      observeAdmission?: ObserveAdmission
    ) => Effect.Effect<readonly VerifiedPrerequisite[], Unavailable>;
    admitRecovery?: import('../../capabilities/job/index.js').RecoveryAdmission;
  },
  read?: (args: string[], signal?: AbortSignal) => Promise<unknown>
): Issues {
  const contextualPromise: typeof githubPromise = (options) =>
    githubPromise({ ...options, defaultRecoveryAdmission: config.admitRecovery });
  const gh =
    read ??
    config.read ??
    ((args: string[], signal?: AbortSignal) =>
      command('gh', args, config.project, signal).then((text) =>
        ['edit', 'comment'].includes(args[1]) ? null : text.trim() ? JSON.parse(text) : null
      ));
  const managedRebases = (config.managedRebases ?? Effect.succeed([])).pipe(
    Effect.map((rebases) => rebases.filter(comparisonChanged))
  );
  const joins = config.joins
    ? prerequisiteJoin(
        config.project,
        config.base,
        { ...config.joins, ignoredCiChecks: config.ignoredCiChecks },
        gh
      )
    : undefined;
  const inspect = (
    number: number,
    prepare = false,
    candidate?: Parameters<Issues['inspect']>[1],
    admitRecovery?: Parameters<NonNullable<Issues['reconcile']>>[0]
  ) =>
    contextualPromise({
      admitRecovery,
      try: async (signal) => {
        if (candidate?.includeCodeFromIssues === undefined)
          return await inspectIssue(number, prepare, signal, candidate);
        const included = candidate.includeCodeFromIssues;
        if (
          included.length > 100 ||
          included.includes(number) ||
          new Set(included).size !== included.length ||
          included.some((item) => !Number.isSafeInteger(item) || item < 1)
        )
          throw new Error('Invalid included issue identities');
        let base = candidate.selectionBase;
        if (!base) {
          // Fetch failure is authoritative. Never substitute a stale tracking ref or configured pin.
          const observed = await command(
            'git',
            ['ls-remote', '--exit-code', 'origin', 'refs/heads/main'],
            config.project,
            signal
          );
          base = z
            .string()
            .regex(/^[a-f0-9]{40}$/)
            .parse(observed.trim().split(/\s+/)[0]);
          await command(
            'git',
            ['fetch', '--no-write-fetch-head', 'origin', base],
            config.project,
            signal
          );
        }
        const selected = githubIssues(
          {
            ...config,
            base,
            prBase: 'main',
            selection: { included, explicit: candidate.explicit },
          },
          gh
        );
        const comparison = candidate.base
          ? { base: candidate.base, prBase: candidate.prBase }
          : undefined;
        if (prepare && selected.prepare)
          await runInContext(selected.prepare(number, admitRecovery), signal);
        return {
          ...(await runInContext(selected.inspect(number, comparison), signal)),
          selectionBase: base,
        };
      },
      catch: (cause) => new Unavailable({ operation: 'inspect-issue', cause }),
    }).pipe(
      Effect.tapError((error) => Effect.logError(error)),
      Effect.withSpan('factory.github.inspect')
    );
  async function joinContext(numbers: readonly number[], signal: AbortSignal) {
    const dynamic = config.readyPrerequisites
      ? await runInContext(
          config.readyPrerequisites(config.selection?.explicit ? numbers : undefined),
          signal
        )
      : [];
    const pending = await joins?.state(numbers);
    const currentAssertions = [...dynamic, ...config.prerequisites];
    // The join retains the original accepted/reviewed association even after
    // retargeting makes the old owning job's publication observation stale.
    const assertions = retainAssertions(currentAssertions, pending?.operation?.layers ?? []);
    const bound = pending?.operation?.layers.every((layer) =>
      assertions.some((item) => sameBinding(item, layer))
    );
    return { assertions, pending, bound };
  }
  type JoinContext = Awaited<ReturnType<typeof joinContext>>;
  type Readiness = Awaited<ReturnType<typeof prerequisiteReadiness>>;
  async function recover(numbers: readonly number[], context: JoinContext, signal: AbortSignal) {
    const { pending, bound } = context;
    if (pending?.operation && bound && !pending.blocked)
      await joins?.prepare(numbers, null, signal);
  }
  async function prepareFresh(
    numbers: readonly number[],
    readiness: Readiness,
    pending: JoinContext['pending'],
    bound: JoinContext['bound'],
    signal: AbortSignal
  ) {
    if (readiness.joinRequired && joins && (!pending?.operation || bound))
      await joins.prepare(numbers, readiness.join, signal, readiness.joinBoundary);
  }
  function joinRequired(
    readiness: Readiness,
    pending: JoinContext['pending'],
    bound: JoinContext['bound']
  ) {
    if (readiness.blockersReady) return false;
    if (pending?.blocked)
      return z.object({ kind: z.literal('conflict') }).safeParse(pending.blocked).success;
    return readiness.joinRequired || !!(pending?.operation && bound);
  }
  function publicReadiness(
    readiness: Readiness,
    pending: JoinContext['pending'],
    bound: JoinContext['bound']
  ) {
    const { join: _join, joinRequired: _required, joinBoundary: _boundary, ...core } = readiness;
    return {
      ...core,
      ...(joins ? { joinRequired: joinRequired(readiness, pending, bound) } : {}),
      recovery: pending?.recovery
        ? z
            .object({
              progress: z.string(),
              classification: z.enum(['SIMPLE', 'COMPLEX']).optional(),
              threadId: z.string().optional(),
              question: z.string().optional(),
            })
            .parse(pending.recovery)
        : undefined,
      ...(pending?.blocked
        ? {
            blockedReason: `Prerequisite join blocked: ${JSON.stringify({ conflict: pending.blocked, recovery: pending.recovery })}`,
          }
        : {}),
    };
  }
  async function joinReadiness(
    numbers: readonly number[],
    prepare: boolean,
    signal: AbortSignal,
    candidate?: Parameters<Issues['inspect']>[1]
  ) {
    const context = await joinContext(numbers, signal);
    const { assertions, pending, bound } = context;
    if (prepare) await recover(numbers, context, signal);
    const replay = bound ? ((await joins?.evidence(numbers, signal)) ?? []) : [];
    const effective = replayAssertions(assertions, replay);
    const readiness = await prerequisiteReadiness(
      { ...config, fetchIncludedCode: config.selection !== undefined, prerequisites: effective },
      numbers,
      gh,
      signal,
      candidate?.base ? { base: candidate.base, prBase: candidate.prBase } : undefined
    );
    if (prepare) await prepareFresh(numbers, readiness, pending, bound, signal);
    return publicReadiness(readiness, pending, bound);
  }
  async function inspectIssue(
    number: number,
    prepare: boolean,
    signal: AbortSignal,
    candidate?: Parameters<Issues['inspect']>[1]
  ) {
    const issue = issueSchema.parse(
      await gh(
        [
          'issue',
          'view',
          String(number),
          '--repo',
          'rafaeltab/wallpaperdb',
          '--json',
          'number,state,author,url,body,labels,title',
        ],
        signal
      )
    );
    if (
      issue.number !== number ||
      issue.url !== `https://github.com/rafaeltab/wallpaperdb/issues/${number}`
    )
      throw new Error('Mismatched issue');
    const native = await readNativeBlockers(gh, number, signal);
    const numbers = blockerNumbers(native, issue.body);
    let readiness: Pick<
      Effect.Success<ReturnType<Issues['inspect']>>,
      | 'blockersReady'
      | 'prerequisite'
      | 'joinRequired'
      | 'recovery'
      | 'blockedReason'
      | 'comparisonInvalid'
    >;
    const omitted = config.selection
      ? numbers.filter((blocker) => !config.selection?.included.includes(blocker))
      : [];
    // Verify omissions before constructing any base. Open mandatory code must be explicitly named.
    let omittedReady = true;
    let comparisonInvalid = false;
    for (const blocker of omitted) {
      const observed = z
        .object({ number: z.number(), state: z.enum(['OPEN', 'CLOSED']) })
        .parse(
          await gh(
            [
              'issue',
              'view',
              String(blocker),
              '--repo',
              'rafaeltab/wallpaperdb',
              '--json',
              'number,state',
            ],
            signal
          )
        );
      if (observed.number !== blocker) throw new Error('Mismatched explicit blocker');
      if (observed.state === 'OPEN') {
        omittedReady = false;
        comparisonInvalid = config.selection?.explicit === true;
        break;
      }
    }
    if (omittedReady && omitted.length) {
      const landing = await prerequisiteReadiness(config, omitted, gh, signal, {
        base: config.base,
        prBase: 'main',
      });
      omittedReady =
        landing.blockersReady &&
        (!landing.prerequisite || landing.prerequisite.base === config.base);
      comparisonInvalid =
        !omittedReady && Boolean(landing.comparisonInvalid || landing.joinRequired);
    }
    if (!omittedReady)
      readiness = {
        blockersReady: false,
        ...(comparisonInvalid ? { comparisonInvalid: true } : {}),
        blockedReason: 'Mandatory prerequisite omitted from inclusion list',
      };
    else {
      readiness = await joinReadiness(
        config.selection?.included ?? numbers,
        prepare,
        signal,
        candidate
      );
      if (config.selection && readiness.blockersReady && !readiness.prerequisite)
        readiness = {
          ...readiness,
          prerequisite: { base: config.base, prBase: 'main', evidence: '[]' },
        };
    }
    return {
      open: issue.state === 'OPEN',
      author: issue.author.login,
      labels: issue.labels.map((label) => label.name),
      url: issue.url,
      title: issue.title,
      blockers: numbers,
      ...readiness,
    };
  }
  const ciRepairApplicable = (failingNames: readonly string[]) =>
    Effect.map(config.ignoredCiChecks ?? Effect.succeed([]), (ignored) =>
      failingNames.some((name) => !ignored.includes(name))
    );
  return {
    observeImplementationBase: (pr) =>
      contextualPromise({
        try: async (signal) => {
          const observed = z
            .object({
              url: z.string().url(),
              headRefName: z.string().min(1),
              state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
              headRefOid: z.string().regex(/^[a-f0-9]{40}$/),
            })
            .parse(
              await gh(
                [
                  'pr',
                  'view',
                  String(pr),
                  '--repo',
                  'rafaeltab/wallpaperdb',
                  '--json',
                  'url,state,headRefOid,headRefName',
                ],
                signal
              )
            );
          if (observed.url !== `https://github.com/rafaeltab/wallpaperdb/pull/${pr}`)
            throw new Error('Mismatched implementation base PR');
          return {
            head: observed.headRefOid,
            branch: observed.headRefName,
            open: observed.state === 'OPEN',
          };
        },
        catch: (cause) => new Unavailable({ operation: 'observe-implementation-base', cause }),
      }).pipe(
        Effect.tapError((error) => Effect.logError(error)),
        Effect.withSpan('factory.github.implementation-base')
      ),
    ciRepairApplicable,
    ...dependencyHandback(gh, blockerNumbers),
    claimPublicationRetry: (intent, request, evidence) =>
      contextualPromise({
        try: (signal) =>
          joins?.claimPublicationRetry(
            intent.issue,
            intent.branch,
            { request, evidence },
            signal
          ) ?? Promise.resolve(false),
        catch: (cause) => new Unavailable({ operation: 'claim-publication-retry', cause }),
      }).pipe(
        Effect.tapError((error) => Effect.logError(error)),
        Effect.withSpan('factory.github.publication-retry')
      ),
    restackActivities: () =>
      Effect.tryPromise({
        try: () => joins?.restackActivities() ?? Promise.resolve([]),
        catch: (cause) => new Unavailable({ operation: 'read-restack-activity', cause }),
      }).pipe(Effect.withSpan('factory.github.restack-activity')),
    recoveries: () =>
      contextualPromise({
        try: (signal) => joins?.recoveries(signal) ?? Promise.resolve([]),
        catch: (cause) => new Unavailable({ operation: 'read-recoveries', cause }),
      }).pipe(
        Effect.tapError((error) => Effect.logError(error)),
        Effect.withSpan('factory.github.recoveries')
      ),
    retainedPublicationPending: (branches) =>
      contextualPromise({
        try: (signal) => joins?.publicationPending(branches, signal) ?? Promise.resolve(false),
        catch: (cause) => new Unavailable({ operation: 'observe-retained-publication', cause }),
      }).pipe(Effect.withSpan('factory.github.retained-publication')),
    reconcile: (admitRecovery, observePrerequisites) =>
      contextualPromise({
        admitRecovery,
        try: async (signal) => {
          await joins?.reconcile(signal);
          const read = (observeAdmission?: ObserveAdmission) =>
            config.readyPrerequisites?.(undefined, observeAdmission) ?? Effect.succeed([]);
          const dynamic = await runInContext(
            observePrerequisites ? observePrerequisites(read) : read(),
            signal
          );
          const rebases = await runInContext(managedRebases, signal);
          await joins?.maintain(
            [
              ...dynamic,
              ...config.prerequisites.filter(
                (item) => !dynamic.some((current) => current.issue === item.issue)
              ),
            ].map((assertion) => projectedAssertion(assertion, rebases)),
            signal
          );
        },
        catch: (cause) => new Unavailable({ operation: 'reconcile-prerequisite-joins', cause }),
      }).pipe(
        Effect.tapError((error) => Effect.logError(error)),
        Effect.withSpan('factory.github.joins.reconcile')
      ),
    repairReplay: (intent, head, repaired, authority, failingNames) =>
      contextualPromise({
        try: (signal) =>
          joins?.repair(
            intent.issue,
            intent.branch,
            head,
            repaired,
            signal,
            authority,
            failingNames ? ciRepairApplicable(failingNames) : undefined
          ) ?? Promise.resolve(false),
        catch: (cause) => new Unavailable({ operation: 'repair-replay', cause }),
      }).pipe(
        Effect.tapError((error) => Effect.logError(error)),
        Effect.withSpan('factory.github.replay-repair')
      ),
    pullRequest: (intent, purpose, owningUrl) =>
      Effect.gen(function* () {
        const replay = yield* Effect.tryPromise({
          try: (signal) => joins?.replayFor(intent.issue, signal) ?? Promise.resolve(null),
          catch: (cause) => new Unavailable({ operation: 'replay-publication', cause }),
        }).pipe(
          Effect.tapError((error) => Effect.logError(error)),
          Effect.withSpan('factory.github.replay-publication')
        );
        const rebases = yield* managedRebases;
        const observed = yield* publication(
          gh,
          replay?.comparison ?? targetBase(intent.prBase, config.prBase),
          replay ?? undefined,
          config.ignoredCiChecks,
          rebases
        )(intent, purpose, owningUrl);
        if (purpose) return observed;
        if (observed.kind === 'found') {
          const comparison = rebases.find(
            ({ url, branch, target }) =>
              url === observed.url && branch === intent.branch && target === observed.base
          );
          if (comparison && config.recordCiFailure && observed.ci?.failingNames?.length)
            yield* config.recordCiFailure({
              pr: comparison.pr,
              url: observed.url,
              head: observed.commit,
              branch: comparison.branch,
              target: comparison.target,
              checks: observed.ci.failingNames,
            });
          if (rebases.some((rebase) => matchesRebasedPull(rebase, intent.branch, observed)))
            return observed;
        }
        const blocked = yield* contextualPromise({
          try: (signal) =>
            observed.kind === 'found'
              ? (joins?.boundaryProblem(intent.issue, intent.branch, observed.commit, signal) ??
                Promise.resolve(false))
              : Promise.resolve(false),
          catch: (cause) => new Unavailable({ operation: 'observe-maintenance-boundary', cause }),
        }).pipe(
          Effect.tapError((error) => Effect.logError(error)),
          Effect.withSpan('factory.github.maintenance-boundary')
        );
        if (blocked && observed.kind === 'found')
          return {
            ...observed,
            ready: false,
            manualRecovery: true,
            lifecycle: 'Verified containing boundary unavailable',
          };
        return replayObservation(replay, observed, intent.branch);
      }),
    inspect: (number, candidate) => inspect(number, false, candidate),
    prepare: (number, admitRecovery, candidate) =>
      Effect.asVoid(inspect(number, true, candidate, admitRecovery)),
  };
}

export function blockerNumbers(native: readonly { number: number }[], body: string): number[] {
  const sections =
    body.match(
      /^(?:#{1,6}[ \t]+Blocked by[^\n]*(?:\n(?!#{1,6}[ \t])[^\n]*)*|Blocked by[ \t]*:[^\n]*(?:\n[ \t]*[-*][ \t]+[^\n]*)*)/gim
    ) ?? [];
  const fallback = sections.flatMap((section) =>
    [
      ...section.matchAll(/(?:github\.com\/rafaeltab\/wallpaperdb\/issues\/|(?<![\w/])#)(\d+)/g),
    ].map((match) => Number(match[1]))
  );
  return [...new Set([...native.map((blocker) => blocker.number), ...fallback])];
}

function targetBase(jobBase?: string, configuredBase = 'main') {
  return jobBase ?? configuredBase;
}

function sameBinding(first: VerifiedPrerequisite, second: VerifiedPrerequisite) {
  return first.issue === second.issue && first.pr === second.pr && first.commit === second.commit;
}
function retainAssertions(
  current: readonly VerifiedPrerequisite[],
  recorded: readonly VerifiedPrerequisite[]
) {
  return [
    ...current,
    ...recorded.filter((layer) => !current.some((item) => item.issue === layer.issue)),
  ];
}
function replayAssertions(
  assertions: readonly VerifiedPrerequisite[],
  replay: readonly (VerifiedPrerequisite & { next: string })[]
) {
  return assertions.map((item) => {
    const changed = replay.find(
      (layer) =>
        sameBinding(item, layer) ||
        (layer.issue === item.issue &&
          layer.pr === item.pr &&
          'reviewedCommit' in layer &&
          layer.reviewedCommit === item.commit)
    );
    return changed ? { ...item, commit: changed.next } : item;
  });
}

/** The retained maintenance path sees the already published comparison,
 * so it does not mistake a managed rebase for an untracked target change. */
function projectedAssertion(assertion: VerifiedPrerequisite, rebases: readonly PublishedRebase[]) {
  let current = assertion;
  for (const rebase of rebases) {
    if (
      rebase.pr !== assertion.pr ||
      rebase.previousHead !== current.commit ||
      (current.branch && rebase.branch !== current.branch) ||
      (current.prBase && rebase.previousTarget !== current.prBase)
    )
      continue;
    current = {
      ...current,
      commit: rebase.head,
      branch: rebase.branch,
      prBase: rebase.target,
      parent: rebase.onto,
      reviewedCommit: current.reviewedCommit ?? current.commit,
    };
  }
  return current;
}

type Replay = Awaited<ReturnType<ReturnType<typeof prerequisiteJoin>['replayFor']>>;
function replayMatches(
  replay: Replay,
  observed: import('../../capabilities/job/index.js').PullRequestObservation,
  branch: string
) {
  return (
    replay &&
    !replay.uncertain &&
    observed.kind === 'found' &&
    replay.branch === branch &&
    observed.commit === replay.next &&
    observed.url === replay.url
  );
}
function originalReview(replay: Replay) {
  return replay?.reviewedCommit ?? replay?.commit;
}

function replayObservation(
  replay: Replay,
  observed: import('../../capabilities/job/index.js').PullRequestObservation,
  branch: string
): import('../../capabilities/job/index.js').PullRequestObservation {
  if (!replay || observed.kind !== 'found') return observed;
  if (invalidReplay(replay, observed))
    return {
      ...observed,
      ready: false,
      manualRecovery: true,
      lifecycle: 'Publication needs manual recovery',
      reviewedCommit: originalReview(replay),
      parent: replay.onto,
    };
  if (pendingReplay(replay, observed, branch))
    return {
      ...observed,
      ready: false,
      manualRecovery: false,
      maintenancePending: true,
      reviewedCommit: originalReview(replay),
      previousHead: replay.commit,
      owningHeads: replay.owningHeads,
      parent: replay.onto,
    };
  if (replayMatches(replay, observed, branch))
    return {
      ...observed,
      reviewedCommit: originalReview(replay),
      previousHead: replay.commit,
      owningHeads: replay.owningHeads,
      parent: replay.onto,
    };
  return observed;
}

function invalidReplay(replay: NonNullable<Replay>, observed: { commit: string }) {
  return (
    replay.manual ||
    (!replay.pending &&
      (replay.uncertain ||
        (!replay.automatic && !replay.comparisonReady) ||
        observed.commit !== replay.next))
  );
}

function pendingReplay(
  replay: NonNullable<Replay>,
  observed: import('../../capabilities/job/index.js').PullRequestObservation,
  branch: string
) {
  return (replay.pending || replay.automatic) && replayMatches(replay, observed, branch);
}
