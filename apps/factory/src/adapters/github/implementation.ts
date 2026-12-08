import { Effect } from 'effect';
import { z } from 'zod';
import { comparisonChanged, type PublishedRebase } from '../../capabilities/rebase/index.js';
import {
  eligible,
  type Issues,
  type ObserveAdmission,
  Unavailable,
} from '../../capabilities/job/index.js';
import { contextualPromise, runInContext } from './context.js';
import { command } from '../../platform/index.js';
import { prerequisiteReadiness, type VerifiedPrerequisite } from './prerequisites.js';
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
  const inspect = (number: number, candidate?: Parameters<Issues['inspect']>[1]) =>
    contextualPromise({
      try: async (signal) => {
        if (candidate?.includeCodeFromIssues === undefined)
          return await inspectIssue(number, signal, candidate);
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
        const comparison = selectionComparison(candidate);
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
  type Readiness = Awaited<ReturnType<typeof prerequisiteReadiness>>;
  type InspectionReadiness = Pick<
    Effect.Success<ReturnType<Issues['inspect']>>,
    'blockersReady' | 'prerequisite' | 'blockedReason' | 'comparisonInvalid'
  >;
  async function verifiedReadiness(
    numbers: readonly number[],
    signal: AbortSignal,
    candidate?: Parameters<Issues['inspect']>[1]
  ) {
    const dynamic = config.readyPrerequisites
      ? await runInContext(
          config.readyPrerequisites(config.selection?.explicit ? numbers : undefined),
          signal
        )
      : [];
    const { divergent, ...readiness } = await prerequisiteReadiness(
      {
        ...config,
        fetchIncludedCode: config.selection !== undefined,
        prerequisites: [...dynamic, ...config.prerequisites],
      },
      numbers,
      gh,
      signal,
      candidate?.base ? { base: candidate.base, prBase: candidate.prBase } : undefined
    );
    // An explicit proposal cannot become executable again without new rebase actions.
    return divergent && config.selection?.explicit
      ? { ...readiness, comparisonInvalid: true as const }
      : readiness;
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
  async function inspectIssue(
    number: number,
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
    const projectStatus = await admissionProjectStatus(issue, candidate, signal);
    const native = await readNativeBlockers(gh, number, signal);
    const numbers = blockerNumbers(native, issue.body);
    const selection = config.selection;
    let included: readonly number[] = numbers;
    let readiness: InspectionReadiness | undefined;
    if (selection) {
      included = selection.included;
      const omitted = numbers.filter((blocker) => !included.includes(blocker));
      // Verify omissions before constructing any base. Open mandatory code must be explicitly named.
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
          readiness = omittedPrerequisiteBlock(selection.explicit === true);
          break;
        }
      }
      if (!readiness && omitted.length) {
        const landing = await prerequisiteReadiness(config, omitted, gh, signal, {
          base: config.base,
          prBase: 'main',
        });
        readiness = omittedLandingBlock(landing);
      }
    }
    if (!readiness)
      readiness = withSelectedBaseFallback(await verifiedReadiness(included, signal, candidate));
    return {
      open: issue.state === 'OPEN',
      author: issue.author.login,
      labels: issue.labels.map((label) => label.name),
      projectStatus,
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
