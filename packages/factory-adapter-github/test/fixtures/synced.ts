import type { AdmissionCi } from '@wallpaperdb/factory-capabilities/admission';
import type { Unavailable } from '@wallpaperdb/factory-capabilities/job';
import { sendTo } from '@wallpaperdb/factory-test-fixtures';
import { Effect } from 'effect';
import type { VerifiedPrerequisite } from '../../src/index.js';
import { githubObservations, syncedAdmission } from '../../src/index.js';
import type { Host } from './github-reads.js';

/**
 * Admission evidence for adapter tests: every read runs one complete general sync through
 * the controlled GitHub protocol and pairs it with the supplied published-PR record.
 */
export function syncedEvidence(options: {
  host: Host;
  admitted?: readonly number[];
  published?: Effect.Effect<readonly VerifiedPrerequisite[], Unavailable>;
  ci?: Effect.Effect<AdmissionCi, Unavailable>;
}) {
  const source = githubObservations(sendTo(options.host.github.github), () =>
    Effect.succeed(options.admitted ?? [])
  );
  return () =>
    Effect.gen(function* () {
      const facts = yield* source.read();
      return yield* syncedAdmission({
        project: options.host.repository,
        facts: Effect.succeed({ facts, complete: true }),
        published: options.published ?? Effect.succeed([]),
        ci: options.ci ?? Effect.succeed({ ignored: [], failures: [], managedRebases: [] }),
        now: Effect.succeed(0),
      }).current();
    });
}
