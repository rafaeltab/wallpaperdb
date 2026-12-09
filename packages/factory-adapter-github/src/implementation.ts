import { Effect } from 'effect';
import { z } from 'zod';
import { comparisonChanged, type PublishedRebase } from '@wallpaperdb/factory-capabilities/rebase';
import {
  eligible,
  type Issues,
  type ObserveAdmission,
  Unavailable,
} from '@wallpaperdb/factory-capabilities/job';
import { contextualPromise } from './context.js';
import { command } from '@wallpaperdb/factory-platform';
import {
  freshAdmissionCheck,
  freshAdmissionScope,
} from '@wallpaperdb/factory-capabilities/admission';
import { readFreshAdmission } from './fresh-admission.js';
import {
  prerequisiteReadiness,
  type SyncedEvidence,
  type VerifiedPrerequisite,
} from './prerequisites.js';
import { dependencyHandback, readNativeBlockers } from './handback.js';
import { readProjectStatus } from './project-status.js';
import { publication } from './publication.js';
import { stackRegistration } from './stack-registration.js';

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
    registerStack?: Issues['registerStack'];
    base: string;
    ignoredCiChecks?: Effect.Effect<readonly string[], Unavailable>;
    ciEvidence?: Parameters<typeof prerequisiteReadiness>[0]['ciEvidence'];
    ciRevision?: Effect.Effect<number, Unavailable>;
    recordCiFailure?: Parameters<typeof prerequisiteReadiness>[0]['recordCiFailure'];
    selection?: { readonly included: readonly number[]; readonly explicit?: boolean };
    prBase?: string;
    prerequisites: readonly VerifiedPrerequisite[];
    managedRebases?: Effect.Effect<readonly PublishedRebase[], Unavailable>;
    readyPrerequisites?: (
      issues?: readonly number[],
      observeAdmission?: ObserveAdmission
    ) => Effect.Effect<readonly VerifiedPrerequisite[], Unavailable>;
    /** Admission evidence over the latest complete sync. When supplied, every inspection
     * except a continuation decides from it and reads nothing per issue from GitHub. */
    synced?: () => Effect.Effect<SyncedEvidence | undefined, Unavailable>;
  },
  read?: (args: string[], signal?: AbortSignal) => Promise<unknown>
): Issues {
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
  // The sync each issue's latest inspection decided on. The fresh check compares GitHub
  // against that same sync, so a sync landing in between cannot hide a changed blocker.
  const decided = new Map<number, SyncedEvidence>();
  const inspectStep = <A>(work: (signal: AbortSignal) => Promise<A>) =>
    contextualPromise({
      try: work,
      catch: (cause) => new Unavailable({ operation: 'inspect-issue', cause }),
    });
  const inspect = (number: number, candidate?: Parameters<Issues['inspect']>[1]) =>
    Effect.gen(function* () {
      const synced = yield* syncedEvidence(candidate);
      if (synced) decided.set(number, synced);
      if (candidate?.includeCodeFromIssues === undefined)
        return yield* inspectIssue(number, candidate, synced);
      const included = candidate.includeCodeFromIssues;
      if (
        included.length > 100 ||
        included.includes(number) ||
        new Set(included).size !== included.length ||
        included.some((item) => !Number.isSafeInteger(item) || item < 1)
      )
        return yield* Effect.fail(
          new Unavailable({
            operation: 'inspect-issue',
            cause: new Error('Invalid included issue identities'),
          })
        );
      let base = candidate.selectionBase;
      if (!base) {
        // Fetch failure is authoritative. Never substitute a stale tracking ref or configured pin.
        base = yield* inspectStep(async (signal) => {
          const observed = await command(
            'git',
            ['ls-remote', '--exit-code', 'origin', 'refs/heads/main'],
            config.project,
            signal
          );
          const resolved = z
            .string()
            .regex(/^[a-f0-9]{40}$/)
            .parse(observed.trim().split(/\s+/)[0]);
          await command(
            'git',
            ['fetch', '--no-write-fetch-head', 'origin', resolved],
            config.project,
            signal
          );
          return resolved;
        });
      }
      const selected = githubIssues(
        {
          ...config,
          base,
          prBase: 'main',
          selection: { included, explicit: candidate.explicit },
          synced: synced ? () => Effect.succeed(synced) : undefined,
        },
        gh
      );
      const comparison = selectionComparison(candidate);
      return {
        ...(yield* selected.inspect(number, comparison)),
        selectionBase: base,
      };
    }).pipe(
      Effect.mapError((error) =>
        error.operation === 'inspect-issue'
          ? error
          : new Unavailable({ operation: 'inspect-issue', cause: error })
      ),
      Effect.tapError((error) => Effect.logError(error)),
      Effect.withSpan('factory.github.inspect')
    );
  // Admitted work keeps reading GitHub directly; everything else decides from the sync.
  function syncedEvidence(
    candidate: Parameters<Issues['inspect']>[1]
  ): Effect.Effect<SyncedEvidence | undefined, Unavailable> {
    if (!config.synced || candidate?.continuation) return Effect.succeed(undefined);
    const readSynced = config.synced;
    return Effect.flatMap(readSynced(), (synced) =>
      synced
        ? Effect.succeed(synced)
        : Effect.fail(
            new Unavailable({
              operation: 'inspect-issue',
              cause: new Error('No complete sync is available'),
            })
          )
    );
  }
  type Readiness = Effect.Success<ReturnType<typeof prerequisiteReadiness>>;
  type InspectionReadiness = Pick<
    Effect.Success<ReturnType<Issues['inspect']>>,
    'blockersReady' | 'prerequisite' | 'blockedReason' | 'comparisonInvalid'
  >;
  function publishedAssertions(
    numbers: readonly number[],
    synced: SyncedEvidence | undefined
  ): Effect.Effect<readonly VerifiedPrerequisite[], Unavailable> {
    const selected = config.selection?.explicit ? numbers : undefined;
    // Only the factory's own record can satisfy an open prerequisite of new work.
    if (synced)
      return Effect.succeed(
        synced.published.filter((item) => !selected || selected.includes(item.issue))
      );
    if (!config.readyPrerequisites) return Effect.succeed([...config.prerequisites]);
    return Effect.map(config.readyPrerequisites(selected), (dynamic) => [
      ...dynamic,
      ...config.prerequisites,
    ]);
  }
  function verifiedReadiness(
    numbers: readonly number[],
    candidate?: Parameters<Issues['inspect']>[1],
    synced?: SyncedEvidence
  ): Effect.Effect<InspectionReadiness, Unavailable> {
    return Effect.gen(function* () {
      const prerequisites = yield* publishedAssertions(numbers, synced);
      const { divergent, ...readiness } = yield* prerequisiteReadiness(
        {
          ...config,
          fetchIncludedCode: config.selection !== undefined,
          prerequisites,
          syncedEvidence: synced,
        },
        numbers,
        gh,
        candidate?.base ? { base: candidate.base, prBase: candidate.prBase } : undefined
      );
      // An explicit proposal cannot become executable again without new rebase actions.
      return divergent && config.selection?.explicit
        ? { ...readiness, comparisonInvalid: true as const }
        : readiness;
    });
  }
  function omittedPrerequisiteBlock(comparisonInvalid: boolean): InspectionReadiness {
    return {
      blockersReady: false,
      ...(comparisonInvalid ? { comparisonInvalid: true } : {}),
      blockedReason: 'Mandatory prerequisite omitted from inclusion list',
    };
  }
  function omittedLandingBlock(landing: Readiness): InspectionReadiness | undefined {
    if (
      landing.blockersReady &&
      (!landing.prerequisite || landing.prerequisite.base === config.base)
    )
      return undefined;
    return omittedPrerequisiteBlock(Boolean(landing.comparisonInvalid || landing.divergent));
  }
  function withSelectedBaseFallback(readiness: InspectionReadiness): InspectionReadiness {
    if (config.selection && readiness.blockersReady && !readiness.prerequisite)
      return {
        ...readiness,
        prerequisite: { base: config.base, prBase: 'main', evidence: '[]' },
      };
    return readiness;
  }
  // Only an otherwise authorized issue can be admitted, so only it pays for the status read.
  // Continuing an existing admission never needs it.
  async function admissionProjectStatus(
    issue: z.infer<typeof issueSchema>,
    candidate: Parameters<Issues['inspect']>[1],
    signal: AbortSignal
  ) {
    if (candidate?.continuation) return null;
    const admissible = eligible({
      open: issue.state === 'OPEN',
      author: issue.author.login,
      labels: issue.labels.map((label) => label.name),
      blockersReady: true,
    });
    return admissible ? await readProjectStatus(gh, issue.number, issue.url, signal) : null;
  }
  interface InspectedIssue {
    readonly open: boolean;
    readonly author: string;
    readonly labels: readonly string[];
    readonly projectStatus: string | null;
    readonly url: string;
    readonly title?: string;
    readonly blockers: readonly number[];
  }
  async function readIssue(
    number: number,
    candidate: Parameters<Issues['inspect']>[1],
    signal: AbortSignal
  ): Promise<InspectedIssue> {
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
    const projectStatus = await admissionProjectStatus(issue, candidate, signal);
    const native = await readNativeBlockers(gh, number, signal);
    return {
      open: issue.state === 'OPEN',
      author: issue.author.login,
      labels: issue.labels.map((label) => label.name),
      projectStatus,
      url: issue.url,
      title: issue.title,
      blockers: blockerNumbers(native, issue.body),
    };
  }
  /** An issue the sync did not collect is off the Project, so nothing about it permits admission. */
  function syncedIssue(number: number, synced: SyncedEvidence): InspectedIssue | undefined {
    const issue = synced.facts.issues.find((item) => item.number === number);
    if (!issue?.author) return undefined;
    const { open, author, labels, projectStatus, url, title, blockers } = issue;
    return { open, author, labels, projectStatus, url, title, blockers };
  }
  const offProject = (number: number) => ({
    open: false,
    author: '',
    labels: [],
    projectStatus: null,
    url: `https://github.com/rafaeltab/wallpaperdb/issues/${number}`,
    blockers: [],
    blockersReady: false,
    blockedReason: 'Issue is not on the WallpaperDB Project in the latest sync.',
  });
  async function blockerOpen(
    blocker: number,
    signal: AbortSignal,
    synced: SyncedEvidence | undefined
  ) {
    if (synced) {
      const observed = synced.facts.issues.find((item) => item.number === blocker);
      if (!observed) throw new Error('Explicit blocker is not in the latest complete sync');
      return observed.open;
    }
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
    return observed.state === 'OPEN';
  }
  // Verify omissions before constructing any base. Open mandatory code must be explicitly named.
  function omittedReadiness(
    omitted: readonly number[],
    explicit: boolean,
    synced: SyncedEvidence | undefined
  ): Effect.Effect<InspectionReadiness | undefined, Unavailable> {
    return Effect.gen(function* () {
      for (const blocker of omitted) {
        if (yield* inspectStep((signal) => blockerOpen(blocker, signal, synced)))
          return omittedPrerequisiteBlock(explicit);
      }
      if (!omitted.length) return undefined;
      const landing = yield* prerequisiteReadiness(
        synced ? { ...config, prerequisites: [], syncedEvidence: synced } : config,
        omitted,
        gh,
        { base: config.base, prBase: 'main' }
      );
      return omittedLandingBlock(landing);
    });
  }
  function inspectIssue(
    number: number,
    candidate?: Parameters<Issues['inspect']>[1],
    synced?: SyncedEvidence
  ) {
    return Effect.gen(function* () {
      if (!synced) {
        const observed = yield* inspectStep((signal) => readIssue(number, candidate, signal));
        return yield* inspectObserved(observed, candidate);
      }
      const issue = syncedIssue(number, synced);
      return issue ? yield* inspectObserved(issue, candidate, synced) : offProject(number);
    });
  }
  function inspectObserved(
    issue: InspectedIssue,
    candidate?: Parameters<Issues['inspect']>[1],
    synced?: SyncedEvidence
  ) {
    return Effect.gen(function* () {
      const selection = config.selection;
      const included = selection ? selection.included : issue.blockers;
      const omitted = selection
        ? yield* omittedReadiness(
            issue.blockers.filter((blocker) => !included.includes(blocker)),
            selection.explicit === true,
            synced
          )
        : undefined;
      const readiness =
        omitted ?? withSelectedBaseFallback(yield* verifiedReadiness(included, candidate, synced));
      return { ...issue, ...readiness };
    });
  }
  const checkAdmission: NonNullable<Issues['checkAdmission']> = (number) =>
    Effect.gen(function* () {
      // Without a sync to compare against, inspection itself reads current GitHub state.
      if (!config.synced) return { kind: 'admitted' as const };
      const synced = decided.get(number) ?? (yield* syncedEvidence(undefined));
      if (!synced)
        return yield* Effect.fail(
          new Unavailable({
            operation: 'fresh-admission-check',
            cause: new Error('No complete sync is available'),
          })
        );
      decided.delete(number);
      const fresh = yield* contextualPromise({
        try: (signal) =>
          readFreshAdmission(gh, freshAdmissionScope(number, synced), blockerNumbers, signal),
        catch: (cause) => new Unavailable({ operation: 'fresh-admission-check', cause }),
      });
      return freshAdmissionCheck(synced, fresh);
    }).pipe(
      Effect.mapError((error) =>
        error.operation === 'fresh-admission-check'
          ? error
          : new Unavailable({ operation: 'fresh-admission-check', cause: error })
      ),
      Effect.tapError((error) => Effect.logError(error)),
      Effect.withSpan('factory.github.fresh-admission-check')
    );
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
    registerStack: config.registerStack ?? stackRegistration(gh),
    pullRequest: (intent, purpose, owningUrl) =>
      Effect.gen(function* () {
        const rebases = yield* managedRebases;
        return yield* publication(
          gh,
          targetBase(intent.prBase, config.prBase),
          config.ignoredCiChecks,
          rebases,
          { read: config.ciEvidence, record: config.recordCiFailure, revision: config.ciRevision }
        )(intent, purpose, owningUrl);
      }),
    inspect,
    checkAdmission,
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

// An explicit selection forwards the caller's comparison, keeping a continuation free of status reads.
function selectionComparison(candidate: NonNullable<Parameters<Issues['inspect']>[1]>) {
  if (candidate.base)
    return { base: candidate.base, prBase: candidate.prBase, continuation: candidate.continuation };
  return candidate.continuation ? { continuation: true as const } : undefined;
}
function targetBase(jobBase?: string, configuredBase = 'main') {
  return jobBase ?? configuredBase;
}
