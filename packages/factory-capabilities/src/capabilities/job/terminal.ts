import { Effect } from 'effect';
import * as messages from './messages.js';
import { attemptIntent } from './restart.js';
import type {
  Control,
  Execution,
  Intent,
  JobReporting,
  JobStore,
  Status,
  Time,
  Unavailable,
} from './contract.js';

type ObservedJob = Extract<Status, { kind: 'job' }>;

/** Reports each terminal status once instead of on every observation.
 * Any other report for the job can overwrite it, so the next observation then reports it again. */
export function terminalReporting({
  service,
  ...evidence
}: {
  service: JobReporting | undefined;
  store: JobStore;
  execution: Execution;
  time: Time;
}) {
  let otherReports = 0;
  let reported: { revision: number; otherReports: number } | undefined;
  const superseding = <A, E>(report: Effect.Effect<A, E>) =>
    report.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          otherReports++;
        })
      )
    );
  const reporting: JobReporting | undefined = service && {
    ...service,
    accepted: (...report) => superseding(service.accepted(...report)),
    failed: (...report) => superseding(service.failed(...report)),
    observed: (...report) => superseding(service.observed(...report)),
  };
  const observeTerminal = (intent: Intent) =>
    Effect.gen(function* () {
      const { control, terminal } = yield* Effect.gen(function* () {
        const control = yield* evidence.store.readControl();
        return {
          control,
          terminal: yield* retainedTerminalStatus({ intent, control, ...evidence }),
        };
      }).pipe(
        Effect.tapError((error) =>
          reporting
            ? reporting.begin().pipe(
                Effect.flatMap((generation) =>
                  reporting.failed(generation, intent, error.operation)
                ),
                Effect.catch(Effect.logError)
              )
            : Effect.void
        )
      );
      const current = { revision: control.revision, otherReports };
      if (
        terminal &&
        service &&
        (reported?.revision !== current.revision || reported.otherReports !== current.otherReports)
      ) {
        yield* service.observed(yield* service.begin(), terminal);
        reported = current;
      }
      return { control, terminal };
    });
  return { reporting, observeTerminal };
}

export function retainedTerminalStatus({
  intent,
  control,
  store,
  execution,
  time,
}: {
  intent: Intent;
  control: Control;
  store: JobStore;
  execution: Execution;
  time: Time;
}): Effect.Effect<ObservedJob | undefined, Unavailable> {
  return Effect.gen(function* () {
    if (control.released) return releasedStatus(intent, control, yield* time.now());
    if (yield* rejectedUnownedLaunch(intent, control, store)) {
      return {
        kind: 'job',
        intent,
        execution: { kind: 'absent' },
        elapsedMs: Math.max(0, (yield* time.now()) - intent.createdAt),
        launchRejected: true,
      };
    }
    if (!control.retirement) return undefined;
    const activeIntent = attemptIntent(intent, control.restart?.index ?? 0);
    const status = retiredStatus(
      { ...intent, branch: activeIntent.branch },
      control,
      control.retirement,
      yield* time.now()
    );
    yield* execution.release?.(activeIntent) ?? Effect.void;
    return status;
  });
}

function rejectedUnownedLaunch(intent: Intent, control: Control, store: JobStore) {
  if (!intent.actionId || control.ownership) return Effect.succeed(false);
  return (store.launchClaim?.() ?? Effect.succeed('unclaimed')).pipe(
    Effect.map((claim) => claim === 'rejected')
  );
}

export function retiredStatus(
  intent: Intent,
  control: Control,
  retirement: NonNullable<Control['retirement']>,
  now: number
): ObservedJob {
  return {
    kind: 'job',
    intent,
    controlRevision: control.revision,
    stageIndex: retirement.stageIndex,
    prerequisite: control.prerequisite,
    publication: control.publication,
    execution: { kind: 'unverified', ...retirement.execution },
    elapsedMs: Math.max(0, now - intent.createdAt),
    delivery: {
      stage: 'ci',
      commit: retirement.publication.commit,
      ready: false,
      landed: true,
      active: false,
      pr: { kind: 'found', ...retirement.publication, ready: false, landed: true },
    },
  };
}

export function releasedStatus(intent: Intent, control: Control, now: number): ObservedJob {
  return {
    kind: 'job',
    intent,
    controlRevision: control.revision,
    execution: { kind: 'absent' },
    elapsedMs: Math.max(0, now - intent.createdAt),
    delivery: {
      stage: control.reconciliation?.pending?.stage ?? 'implementation',
      commit: control.reconciliation?.pending?.commit ?? intent.base,
      activity: 'dependency-handback',
      active: false,
      ready: false,
      landed: false,
      progress: messages.attemptReleased,
    },
  };
}
