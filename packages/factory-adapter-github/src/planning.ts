import { Effect } from 'effect';
import { Unavailable, type Issues, type Job } from '@wallpaperdb/factory-capabilities/job';
import { GitHubAdapterError } from './errors.js';
import {
  matchesImplementationBase,
  type PlanningSource,
  type PlanningIssue,
} from '@wallpaperdb/factory-capabilities/plan';
import type { Facts } from '@wallpaperdb/factory-capabilities/observe';
import { prerequisiteReadiness } from './prerequisites.js';
import { fetchedMain } from './fetched-main.js';
import { githubIssues } from './implementation.js';
type InspectedIssue = Effect.Success<ReturnType<Issues['inspect']>>;

function explicitBaseProblem(
  issue: InspectedIssue,
  expected: Parameters<typeof matchesImplementationBase>[0]
) {
  if (
    issue.blockersReady &&
    issue.selectionBase &&
    issue.prerequisite &&
    matchesImplementationBase(expected, issue.prerequisite, issue.selectionBase)
  )
    return undefined;
  return issue.blockedReason ?? 'The proposed base is not currently eligible';
}

function prerequisiteProblem(issue: InspectedIssue) {
  return issue.blockersReady
    ? undefined
    : (issue.blockedReason ??
        'Included code or explicit prerequisites are not verified and executable');
}

export function githubPlanning(
  config: Parameters<typeof githubIssues>[0],
  job: Job,
  contextIssues?: () => Effect.Effect<readonly number[], Unavailable>
): PlanningSource {
  return {
    verify: (selection, action) =>
      Effect.map(
        githubIssues(config).inspect(selection.issue, {
          includeCodeFromIssues: selection.includeCodeFromIssues,
          ...(action ? { explicit: true } : {}),
        }),
        (issue) => (action ? explicitBaseProblem(issue, action.base) : prerequisiteProblem(issue))
      ),
    read: () =>
      Effect.gen(function* () {
        // Planning reads only the latest complete sync; it makes no GitHub request of its own.
        const synced = yield* config.synced?.() ?? Effect.succeed(undefined);
        if (!synced)
          return yield* Effect.fail(
            new Unavailable({ operation: 'planning-discovery', cause: 'No complete sync' })
          );
        const issues = githubIssues({ ...config, synced: () => Effect.succeed(synced) });
        const currentCode = synced.published;
        const owningIssues = contextIssues ? yield* contextIssues() : [];
        const collected = yield* Effect.try({
          try: () =>
            planningIssues(synced.facts, [
              ...currentCode.map((item) => item.issue),
              ...owningIssues,
            ]),
          catch: (cause) => new Unavailable({ operation: 'planning-discovery', cause }),
        }).pipe(
          Effect.tapError((error) => Effect.logError(error)),
          Effect.withSpan('factory.github.planning')
        );
        // One lookup of main serves the whole read, and the next read looks again.
        const selectionBase = collected.some(includesBlockers)
          ? yield* fetchedMain(config.project).pipe(
              Effect.tapError((error) => Effect.logError(error)),
              Effect.withSpan('factory.github.planning-base')
            )
          : undefined;
        const enriched: PlanningIssue[] = yield* Effect.forEach(
          collected,
          (issue) =>
            Effect.gen(function* () {
              const readiness = yield* issues.inspect(
                issue.number,
                includesBlockers(issue)
                  ? { includeCodeFromIssues: issue.blockers, selectionBase }
                  : undefined
              );
              return {
                ...issue,
                blockersReady: readiness.blockersReady,
                blockedReason: readiness.blockedReason,
                prerequisite: readiness.prerequisite,
                prerequisiteEvidence: JSON.stringify(
                  currentCode.filter((p) => issue.blockers.includes(p.issue))
                ),
              };
            }),
          { concurrency: 4 }
        );
        const rebases = yield* config.managedRebases ?? Effect.succeed([]);
        const rewritten = new Set(rebases.map(({ pr }) => pr));
        const availableCode = yield* Effect.forEach(
          currentCode,
          (assertion) =>
            rewritten.has(assertion.pr)
              ? prerequisiteReadiness(
                  {
                    ...config,
                    prerequisites: currentCode,
                    managedRebases: Effect.succeed(rebases),
                    syncedEvidence: synced,
                  },
                  [assertion.issue],
                  config.send
                ).pipe(
                  Effect.map((verified) =>
                    verified.prerequisite?.pullRequest === assertion.pr
                      ? {
                          issue: assertion.issue,
                          pr: assertion.pr,
                          commit: verified.prerequisite.base,
                        }
                      : undefined
                  ),
                  Effect.mapError(
                    (cause) => new Unavailable({ operation: 'planning-rebased-code', cause })
                  )
                )
              : Effect.succeed(assertion),
          { concurrency: 4 }
        );
        return {
          issues: enriched,
          publicationSources: currentCode.map(({ issue, pr }) => ({ issue, pr })),
          availableCode: availableCode.flatMap((code) =>
            code ? [{ issue: code.issue, pr: code.pr, commit: code.commit }] : []
          ),
          job: yield* job.status(),
          capacity: { concurrency: 1 as const, admission: 1 as const },
        };
      }),
  };
}

type PlanningContext = Omit<PlanningIssue, 'blockersReady' | 'prerequisiteEvidence'>;

/** An issue that names itself as a blocker is inspected without including any code. */
const includesBlockers = ({ number, blockers }: PlanningContext) =>
  blockers.length > 0 && !blockers.includes(number);

/** Ready issues with their owning, parent and blocker context, all from one complete sync. */
function planningIssues(facts: Facts, context: readonly number[]): PlanningContext[] {
  const candidates = facts.issues.filter((issue) => issue.open && issue.candidate);
  if (candidates.length >= 1000)
    throw new GitHubAdapterError({ message: 'Discovery exceeds supported bound' });
  const queue = [...candidates.map((issue) => issue.number), ...context];
  const result: PlanningContext[] = [];
  const seen = new Set<number>();
  while (queue.length) {
    const number = queue.shift();
    if (number === undefined || seen.has(number)) continue;
    seen.add(number);
    if (seen.size > 1000)
      throw new GitHubAdapterError({ message: 'Context exceeds supported bound' });
    const issue = facts.issues.find((item) => item.number === number);
    // The sync does not carry issues that left the Project; their dependents stay blocked.
    if (!issue?.author) continue;
    result.push({
      number,
      url: issue.url,
      title: issue.title,
      body: issue.body ?? '',
      author: issue.author,
      open: issue.open,
      labels: issue.labels,
      // The sync carries no comment bodies. The planner fetches the comments it needs.
      comments: [],
      blockers: issue.blockers,
      parents: issue.parents,
      metadata: {
        number,
        url: issue.url,
        title: issue.title,
        open: issue.open,
        candidate: issue.candidate,
        labels: issue.labels,
        assignees: issue.assignees,
        projectStatus: issue.projectStatus,
        projectPriority: issue.projectPriority,
        projectSize: issue.projectSize,
        commentCount: issue.commentCount,
        blockers: issue.blockers,
        parents: issue.parents,
        pullRequests: issue.pullRequests.flatMap((pr) => {
          const pull = facts.pullRequests.find((item) => item.number === pr);
          return pull ? [{ number: pull.number, url: pull.url, state: pull.state }] : [];
        }),
      },
    });
    queue.push(...issue.blockers, ...issue.parents);
  }
  return result;
}
