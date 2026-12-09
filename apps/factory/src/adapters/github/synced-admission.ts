import { Effect } from 'effect';
import { admissionVerdict, type AdmissionCi } from '../../capabilities/admission/index.js';
import { Unavailable } from '../../capabilities/job/index.js';
import type { Facts } from '../../capabilities/observe/index.js';
import { command } from '../../platform/index.js';
import { ancestor } from './ancestry.js';
import type { SyncedEvidence, VerifiedPrerequisite } from './prerequisites.js';

export type { SyncedEvidence } from './prerequisites.js';

/**
 * Build admission evidence from one complete sync, the factory's own published-PR record
 * and local git ancestry. It never reads the GitHub API.
 */
export function syncedAdmission(config: {
  project: string;
  /** The latest complete sync; undefined before the first one. */
  facts: Effect.Effect<Facts | undefined, Unavailable>;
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
  const containedCommits = (facts: Facts) =>
    Effect.tryPromise({
      try: async (signal) => {
        const target = facts.defaultBranch;
        if (!target) return;
        const prerequisites = new Set(facts.issues.flatMap((issue) => issue.blockers));
        for (const pull of facts.pullRequests) {
          const commit = pull.landing?.commit;
          if (
            !commit ||
            contained.has(commit) ||
            absent.has(`${target.tip}:${commit}`) ||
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
          if (await ancestor(config.project, commit, target.tip, signal)) contained.add(commit);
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
  const latest = Effect.flatMap(config.facts, (facts) =>
    facts ? evidence(facts) : Effect.succeed(undefined)
  );
  // One sync per factory rebase: a sync that still lags afterwards waits for the next cycle.
  const resynced = new Set<string>();
  const rebasedSince = ({ facts, ci }: SyncedEvidence) =>
    ci.managedRebases.flatMap((rebase) =>
      facts.pullRequests.some(
        (pull) =>
          pull.number === rebase.pr &&
          pull.head === rebase.previousHead &&
          pull.head !== rebase.head
      )
        ? [`${rebase.pr}:${rebase.head}`]
        : []
    );
  return {
    evidence,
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
