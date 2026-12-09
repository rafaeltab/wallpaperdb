import { Effect } from 'effect';
import {
  admissionVerdict,
  rebaseSupersedes,
  type AdmissionCi,
} from '@wallpaperdb/factory-capabilities/admission';
import { Unavailable } from '@wallpaperdb/factory-capabilities/job';
import type { Facts } from '@wallpaperdb/factory-capabilities/observe';
import { command } from '@wallpaperdb/factory-platform';
import { ancestor } from './ancestry.js';
import type { SyncedEvidence, VerifiedPrerequisite } from './prerequisites.js';

export type { SyncedEvidence } from './prerequisites.js';

/**
 * Build admission evidence from one complete sync, the factory's own published-PR record
 * and local git ancestry. It never reads the GitHub API.
 */
export function syncedAdmission(config: {
  project: string;
  /** The stored facts, and whether they are one complete sync or a sync still reporting. */
  facts: Effect.Effect<{ facts?: Facts; complete: boolean }, Unavailable>;
  published: Effect.Effect<readonly VerifiedPrerequisite[], Unavailable>;
  ci: Effect.Effect<AdmissionCi, Unavailable>;
  now: Effect.Effect<number, Unavailable>;
  /** Run one sync. Used when the retained sync cannot answer an admission question. */
  refresh?: () => Effect.Effect<void, Unavailable>;
}) {
  // A commit the default branch contained stays contained; absence is only known per tip.
  const contained = new Set<string>();
  const absent = new Set<string>();
  const fetched = new Set<string>();
  const known = (commit: string, signal: AbortSignal) =>
    command('git', ['cat-file', '-e', `${commit}^{commit}`], config.project, signal).then(
      () => true,
      (cause) => {
        // Git reports a missing object by exit code. Anything else leaves the answer unknown.
        if (cause instanceof Error && 'code' in cause && (cause.code === 1 || cause.code === 128))
          return false;
        throw cause;
      }
    );
  const containedCommits = (facts: Facts) =>
    Effect.tryPromise({
      try: async (signal) => {
        const prerequisites = new Set(facts.issues.flatMap((issue) => issue.blockers));
        const target = facts.defaultBranch;
        if (!target) return;
        for (const pull of facts.pullRequests) {
          const commit = pull.landing?.commit;
          if (
            !commit ||
            contained.has(commit) ||
            absent.has(`${target.tip}:${commit}`) ||
            // Admission asks about delivery only for the blockers the sync names.
            !pull.linkedIssues.some((issue) => prerequisites.has(issue))
          )
            continue;
          if (!fetched.has(target.tip)) {
            // An explicit object fetch leaves FETCH_HEAD, tracking refs and the checkout alone.
            await command(
              'git',
              ['fetch', '--no-tags', '--no-write-fetch-head', 'origin', target.tip],
              config.project,
              signal
            );
            fetched.add(target.tip);
          }
          // A merge the fetched tip does not reach yet is unknown locally: not contained.
          const delivered =
            (await known(commit, signal)) &&
            (await ancestor(config.project, commit, target.tip, signal));
          if (delivered) contained.add(commit);
          else absent.add(`${target.tip}:${commit}`);
        }
      },
      catch: (cause) => new Unavailable({ operation: 'admission-ancestry', cause }),
    });
  const evidence = (facts: Facts): Effect.Effect<SyncedEvidence, Unavailable> =>
    Effect.gen(function* () {
      yield* containedCommits(facts);
      return {
        facts,
        published: yield* config.published,
        ci: yield* config.ci,
        defaultBranchContains: (commit: string) => contained.has(commit),
      };
    }).pipe(Effect.withSpan('factory.github.admission-evidence'));
  // A running sync replaces facts piece by piece. Evidence is the latest complete sync
  // only, held until the next one completes.
  let held: Facts | undefined;
  const completed = Effect.map(config.facts, (stored) => {
    if (stored.complete) held = stored.facts;
    return held;
  });
  const latest = Effect.flatMap(completed, (facts) =>
    facts ? evidence(facts) : Effect.succeed(undefined)
  );
  // One sync per factory rebase: a sync that still lags afterwards waits for the next cycle.
  const resynced = new Set<string>();
  const rebasedSince = ({ facts, ci }: SyncedEvidence) =>
    ci.managedRebases.flatMap((rebase) =>
      facts.pullRequests.some((pull) => rebaseSupersedes(rebase, pull))
        ? [`${rebase.pr}:${rebase.head}`]
        : []
    );
  return {
    evidence,
    /** Hold the sync that just completed, before a following sync starts replacing it. */
    completed: Effect.asVoid(completed),
    /**
     * Evidence over the latest complete sync, or undefined when none completed. Syncs first
     * when there is none yet or when the factory rebased a pull request the sync still shows
     * on its old head, so the factory never waits a cycle on its own publication.
     */
    current: (): Effect.Effect<SyncedEvidence | undefined, Unavailable> =>
      Effect.gen(function* () {
        const retained = yield* latest;
        const behind = retained ? rebasedSince(retained).filter((key) => !resynced.has(key)) : [];
        if (!config.refresh || (retained && !behind.length)) return retained;
        for (const key of behind) resynced.add(key);
        yield* config.refresh();
        return yield* latest;
      }),
    /** Record the admission verdict of every ready issue on the facts that produced it. */
    evaluate: (facts: Facts): Effect.Effect<Facts, Unavailable> =>
      Effect.gen(function* () {
        const basis = yield* evidence(facts);
        const verifiedAt = yield* config.now;
        return {
          ...facts,
          issues: facts.issues.map((issue) => {
            if (!issue.candidate) return issue;
            const verdict = admissionVerdict(issue.number, basis);
            return {
              ...issue,
              evaluation: {
                allowed: verdict.allowed,
                blockersReady: verdict.blockersReady,
                verifiedAt,
                ...(verdict.reason === undefined ? {} : { reason: verdict.reason }),
                prerequisites: verdict.prerequisites.map((proof) =>
                  proof.basis === 'verified-unmerged'
                    ? {
                        issue: proof.issue,
                        pr: proof.pr,
                        commit: proof.commit,
                        parent: proof.parent,
                        prBase: proof.prBase,
                        basis: proof.basis,
                      }
                    : { issue: proof.issue, pr: proof.pr, commit: proof.commit, basis: proof.basis }
                ),
              },
            };
          }),
        };
      }),
  };
}
