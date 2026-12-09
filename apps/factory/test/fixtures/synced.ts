import { Effect } from 'effect';
import { githubObservations, syncedAdmission } from '../../src/adapters/github/index.js';
import type { VerifiedPrerequisite } from '../../src/adapters/github/index.js';
import type { AdmissionCi } from '../../src/capabilities/admission/index.js';
import type { Unavailable } from '../../src/capabilities/job/index.js';

/**
 * Admission evidence for adapter tests: every read runs one complete general sync through
 * the controlled GitHub protocol and pairs it with the supplied published-PR record.
 */
export function syncedEvidence(options: {
  project: string;
  read?: (args: string[], signal?: AbortSignal) => Promise<unknown>;
  admitted?: readonly number[];
  published?: Effect.Effect<readonly VerifiedPrerequisite[], Unavailable>;
  ci?: Effect.Effect<AdmissionCi, Unavailable>;
}) {
  const source = githubObservations(
    options.project,
    () => Effect.succeed(options.admitted ?? []),
    undefined,
    options.read
  );
  return () =>
    Effect.gen(function* () {
      const facts = yield* source.read();
      return yield* syncedAdmission({
        project: options.project,
        facts: Effect.succeed({ facts, complete: true }),
        published: options.published ?? Effect.succeed([]),
        ci: options.ci ?? Effect.succeed({ ignored: [], failures: [], managedRebases: [] }),
        now: Effect.succeed(0),
      }).current();
    });
}
