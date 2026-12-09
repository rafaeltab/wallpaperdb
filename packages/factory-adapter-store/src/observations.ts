import { eq } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { Effect } from 'effect';
import { Unavailable } from '@wallpaperdb/factory-capabilities/job';
import { StoreAdapterError } from './errors.js';
import {
  jobObservationIsOlder,
  retainedWaitDelivery,
  retainIssuePullRequests,
  retainIssueVerdict,
  retainUnobservedFacts,
  type Facts,
  type ItemFreshness,
  type ItemObservation,
  type ObservationStore,
  type PullObservation,
  type ReportingState,
  type ReportingStore,
} from '@wallpaperdb/factory-capabilities/observe';
import {
  githubIssues,
  githubPulls,
  githubRichFacts,
  stateConnection,
  observationRefresh as table,
} from '@wallpaperdb/factory-platform';
export function sqliteObservations(directory: string): ObservationStore & ReportingStore {
  const operation = <A>(work: () => A) =>
    Effect.try({
      try: work,
      catch: (cause) => new Unavailable({ operation: 'observation-store', cause }),
    }).pipe(Effect.tapError(Effect.logError), Effect.withSpan('factory.observation-store'));
  return {
    begin: () =>
      operation(() =>
        stateConnection(directory, (db) =>
          db.transaction((tx) => {
            const prior = tx
              .select()
              .from(githubRichFacts)
              .where(eq(githubRichFacts.id, 1))
              .get()?.value;
            const generation = (prior?.reporting?.generation ?? 0) + 1;
            const legacyObservedAt = prior
              ? undefined
              : tx.select().from(table).where(eq(table.id, 1)).get()?.observedAt;
            const value = beginReporting(prior, legacyObservedAt, generation, () => ({
              issues: tx.select().from(githubIssues).all(),
              pullRequests: tx.select().from(githubPulls).all(),
            }));
            tx.insert(githubRichFacts)
              .values({ id: 1, value })
              .onConflictDoUpdate({ target: githubRichFacts.id, set: { value } })
              .run();
            return generation;
          })
        )
      ),
    publish: (generation, items) =>
      operation(() =>
        stateConnection(directory, (db) =>
          db.transaction((tx) => {
            const prior = tx
              .select()
              .from(githubRichFacts)
              .where(eq(githubRichFacts.id, 1))
              .get()?.value;
            if (!prior?.reporting || generation > prior.reporting.generation)
              throw new StoreAdapterError({ message: 'Unknown reporting generation' });
            const row = tx.select().from(table).where(eq(table.id, 1)).get();
            const { facts, freshness, jobs, jobsObservedAt } = mergePublishedItems(
              prior.facts,
              prior.reporting,
              row,
              generation,
              items
            );
            const value = { ...prior, facts, reporting: { ...prior.reporting, items: freshness } };
            tx.update(githubRichFacts).set({ value }).where(eq(githubRichFacts.id, 1)).run();
            tx.insert(table)
              .values({ id: 1, jobs, jobsObservedAt })
              .onConflictDoUpdate({
                target: table.id,
                set: { jobs, jobsObservedAt },
              })
              .run();
          })
        )
      ),
    read: () =>
      operation(() =>
        stateConnection(directory, (db) => {
          const row = db.select().from(table).where(eq(table.id, 1)).get();
          const rich = db
            .select()
            .from(githubRichFacts)
            .where(eq(githubRichFacts.id, 1))
            .get()?.value;
          return projectObservation(row, rich, () => ({
            issues: db.select().from(githubIssues).all(),
            pullRequests: db.select().from(githubPulls).all(),
          }));
        })
      ),
    refresh: (value) =>
      operation(() =>
        stateConnection(directory, (db) =>
          db.transaction((tx) => {
            const retained = tx
              .select()
              .from(githubRichFacts)
              .where(eq(githubRichFacts.id, 1))
              .get()?.value;
            if (
              value.generation !== undefined &&
              value.generation < (retained?.reporting?.completedGeneration ?? 0)
            )
              return;
            const changes = refreshChanges(value);
            const rich = prepareRefreshedFacts(tx, value);
            if (rich) {
              const { facts } = rich;
              tx.insert(githubRichFacts)
                .values({ id: 1, value: rich })
                .onConflictDoUpdate({ target: githubRichFacts.id, set: { value: rich } })
                .run();
              tx.delete(githubIssues).run();
              tx.delete(githubPulls).run();
              for (const issue of facts.issues) tx.insert(githubIssues).values(issue).run();
              for (const pr of facts.pullRequests) tx.insert(githubPulls).values(pr).run();
            }
            tx.insert(table)
              .values({ id: 1, ...changes })
              .onConflictDoUpdate({ target: table.id, set: changes })
              .run();
          })
        )
      ),
    jobs: (jobs, jobsObservedAt) =>
      operation(() =>
        stateConnection(directory, (db) => {
          const rich = db
            .select()
            .from(githubRichFacts)
            .where(eq(githubRichFacts.id, 1))
            .get()?.value;
          const prior = db.select().from(table).where(eq(table.id, 1)).get();
          const current = new Map(
            (prior?.jobs ?? []).flatMap((job) =>
              job.kind === 'job' ? [[job.intent.id, job] as const] : []
            )
          );
          const retainedJobs = jobs.map((job) =>
            job.kind === 'job' && rich?.reporting?.items[`job:${job.intent.id}`]
              ? (current.get(job.intent.id) ?? job)
              : job
          );
          const present = new Set(
            retainedJobs.flatMap((job) => (job.kind === 'job' ? [job.intent.id] : []))
          );
          for (const job of current.values()) {
            if (!present.has(job.intent.id) && rich?.reporting?.items[`job:${job.intent.id}`])
              retainedJobs.push(job);
          }
          db.insert(table)
            .values({ id: 1, jobs: retainedJobs, jobsObservedAt })
            .onConflictDoUpdate({
              target: table.id,
              set: { jobs: retainedJobs, jobsObservedAt },
            })
            .run();
        })
      ),
  };
}

function beginReporting(
  prior: RichFacts | undefined,
  legacyObservedAt: number | null | undefined,
  generation: number,
  readLegacyFacts: () => Facts
): RichFacts {
  return {
    observedAt: prior?.observedAt ?? legacyObservedAt ?? 0,
    facts:
      prior?.facts ??
      (legacyObservedAt == null ? { issues: [], pullRequests: [] } : readLegacyFacts()),
    reporting: { ...prior?.reporting, generation, items: prior?.reporting?.items ?? {} },
  };
}

function projectObservation(
  row: ObservationRow | undefined,
  rich: RichFacts | undefined,
  readLegacyFacts: () => Facts
) {
  return {
    ...refreshObservation(row),
    items: rich?.reporting?.items,
    facts: readableFacts(rich, row?.observedAt, readLegacyFacts),
    jobs: row?.jobs ?? undefined,
    jobsObservedAt: row?.jobsObservedAt ?? undefined,
  };
}

function refreshObservation(row: ObservationRow | undefined) {
  return {
    startedAt: row?.startedAt ?? undefined,
    observedAt: row?.observedAt ?? undefined,
    failedAt: row?.failedAt ?? undefined,
    error: row?.error ?? undefined,
  };
}

function readableFacts(
  rich: RichFacts | undefined,
  observedAt: number | null | undefined,
  readLegacyFacts: () => Facts
) {
  if (rich !== undefined && (rich.reporting !== undefined || rich.observedAt === observedAt))
    return rich.facts;
  return observedAt == null ? undefined : readLegacyFacts();
}

type RichFacts = (typeof githubRichFacts.$inferSelect)['value'];
type Refresh = Parameters<ObservationStore['refresh']>[0];
type Transaction = Parameters<
  Parameters<BetterSQLite3Database<Record<string, unknown>>['transaction']>[0]
>[0];

function refreshChanges(value: Refresh) {
  return {
    startedAt: value.startedAt,
    ...(value.observedAt !== undefined
      ? { observedAt: value.observedAt, failedAt: null, error: null }
      : {}),
    ...(value.failedAt !== undefined ? { failedAt: value.failedAt, error: value.error } : {}),
  };
}

function prepareRefreshedFacts(tx: Transaction, value: Refresh): RichFacts | undefined {
  if (!value.facts) return;
  const prior = tx.select().from(githubRichFacts).where(eq(githubRichFacts.id, 1)).get()?.value;
  const oldIssues = prior?.facts.issues ?? tx.select().from(githubIssues).all();
  const oldPulls = prior?.facts.pullRequests ?? tx.select().from(githubPulls).all();
  const lastObservedAt = value.facts.unobserved
    ? (prior?.observedAt ?? tx.select().from(table).where(eq(table.id, 1)).get()?.observedAt)
    : undefined;
  return projectRefreshedFacts(value, value.facts, prior, oldIssues, oldPulls, lastObservedAt);
}

function projectRefreshedFacts(
  value: Refresh,
  incoming: Facts,
  prior: RichFacts | undefined,
  oldIssues: Facts['issues'],
  oldPulls: Facts['pullRequests'],
  lastObservedAt: number | null | undefined
): RichFacts {
  const versions = { ...prior?.reporting?.items };
  seedWithheldFreshness(
    incoming.unobserved,
    oldIssues,
    oldPulls,
    lastObservedAt,
    prior?.reporting,
    versions
  );
  const retained = retainUnobservedFacts(incoming, {
    ...prior?.facts,
    issues: oldIssues,
    pullRequests: oldPulls,
  });
  const merge = createRefreshMerger(value.generation, value.observedAt, versions);
  const issues =
    incoming.unobserved === 'issues' ? retained.issues : merge('issue', retained.issues, oldIssues);
  const pullRequests =
    incoming.unobserved === 'pullRequests'
      ? retained.pullRequests
      : merge('pull', retained.pullRequests, oldPulls);
  const facts = {
    ...incoming,
    issues,
    pullRequests,
    verifiedPrBases:
      incoming.unobserved === 'pullRequests'
        ? retained.verifiedPrBases
        : retainVerifiedEdges(
            incoming.verifiedPrBases,
            (number) => incoming.pullRequests.find((pr) => pr.number === number),
            (number) => pullRequests.find((pr) => pr.number === number)
          ),
  };
  return {
    ...prior,
    observedAt: value.observedAt ?? 0,
    facts,
    ...refreshedReporting(prior?.reporting, value.generation, incoming.unobserved, versions),
  };
}

function seedWithheldFreshness(
  unobserved: Facts['unobserved'],
  oldIssues: Facts['issues'],
  oldPulls: Facts['pullRequests'],
  lastObservedAt: number | null | undefined,
  reporting: ReportingState | undefined,
  versions: Record<string, ItemFreshness>
) {
  if (!unobserved || lastObservedAt == null) return;
  const withheld = unobserved === 'issues' ? oldIssues : oldPulls;
  const kind = unobserved === 'issues' ? 'issue' : 'pull';
  for (const item of withheld)
    versions[`${kind}:${item.number}`] ??= {
      generation: reporting?.completedGeneration ?? 0,
      sequence: 0,
      attemptedAt: lastObservedAt,
      observedAt: lastObservedAt,
    };
}

function createRefreshMerger(
  generation: number | undefined,
  observedAt: number | undefined,
  versions: Record<string, ItemFreshness>
) {
  return <T extends { number: number }>(
    kind: 'issue' | 'pull',
    incoming: readonly T[],
    previous: readonly T[]
  ): T[] => {
    if (generation === undefined) return [...incoming];
    const newer = previous.filter(
      (item) => (versions[`${kind}:${item.number}`]?.generation ?? 0) > generation
    );
    const newerIds = new Set(newer.map((item) => item.number));
    const accepted = incoming.filter((item) => !newerIds.has(item.number));
    for (const item of accepted)
      versions[`${kind}:${item.number}`] = {
        generation,
        sequence: Number.MAX_SAFE_INTEGER,
        attemptedAt: observedAt ?? 0,
        observedAt,
      };
    return [...accepted, ...newer];
  };
}

function refreshedReporting(
  prior: ReportingState | undefined,
  generation: number | undefined,
  unobserved: Facts['unobserved'],
  items: Record<string, ItemFreshness>
): Pick<RichFacts, 'reporting'> {
  if (generation !== undefined)
    return {
      reporting: {
        ...prior,
        generation: prior?.generation ?? generation,
        completedGeneration: generation,
        items,
      },
    };
  if (unobserved) return { reporting: { ...prior, generation: prior?.generation ?? 0, items } };
  return {};
}

type ObservationRow = typeof table.$inferSelect;
type ReportedJob = Extract<ItemObservation, { kind: 'job' }>['value'];
interface PublishedCollections {
  issues: Map<number, Facts['issues'][number]>;
  pulls: Map<number, PullObservation>;
  jobs: Map<string, ReportedJob>;
}

function mergePublishedItems(
  prior: Facts,
  reporting: ReportingState,
  row: ObservationRow | undefined,
  generation: number,
  items: readonly ItemObservation[]
) {
  const freshness = { ...reporting.items };
  const issues = new Map(prior.issues.map((item) => [item.number, item]));
  const pulls = new Map(prior.pullRequests.map((item) => [item.number, item]));
  const jobs = new Map<string, ReportedJob>(
    (row?.jobs ?? []).flatMap((item) => (item.kind === 'job' ? [[item.intent.id, item]] : []))
  );
  const collections = { issues, pulls, jobs };
  let jobsObservedAt = row?.jobsObservedAt;
  for (const item of items) {
    const itemGeneration = publishableGeneration(reporting, generation, item);
    if (itemGeneration === undefined) continue;
    const key = publishedItemKey(item);
    const previous = freshness[key];
    const priorJob = item.kind === 'job' ? jobs.get(item.value.intent.id) : undefined;
    if (item.kind === 'job' && jobObservationIsOlder(priorJob, item.value)) continue;
    if (hasCurrentOrNewerVersion(previous, itemGeneration, item.sequence)) continue;

    freshness[key] = publishedFreshness(item, itemGeneration, previous);
    jobsObservedAt = mergePublishedFact(collections, item, priorJob, jobsObservedAt);
  }
  return {
    facts: {
      ...prior,
      verifiedPrBases: retainVerifiedEdges(
        prior.verifiedPrBases,
        (number) => prior.pullRequests.find((pr) => pr.number === number),
        (number) => pulls.get(number)
      ),
      issues: [...issues.values()],
      pullRequests: [...pulls.values()],
    },
    freshness,
    jobs: [...jobs.values()],
    jobsObservedAt,
  };
}

function mergePublishedFact(
  { issues, pulls, jobs }: PublishedCollections,
  item: ItemObservation,
  priorJob: ReportedJob | undefined,
  jobsObservedAt: ObservationRow['jobsObservedAt'] | undefined
) {
  if (item.kind === 'issue') {
    const previous = issues.get(item.value.number);
    const current = retainIssueVerdict(item.value, previous);
    issues.set(
      current.number,
      item.pullRequestsUnobserved ? retainIssuePullRequests(current, previous) : current
    );
  }
  if (item.kind === 'pull')
    pulls.set(item.value.number, mergePullAssociations(pulls.get(item.value.number), item.value));
  if (item.kind === 'job') {
    jobs.set(item.value.intent.id, {
      ...item.value,
      delivery: retainedWaitDelivery(priorJob, item.value),
      acknowledgement: item.value.acknowledgement ?? priorJob?.acknowledgement,
    });
    return Math.max(jobsObservedAt ?? 0, item.at);
  }
  return jobsObservedAt;
}

function publishableGeneration(
  reporting: ReportingState,
  batchGeneration: number,
  item: ItemObservation
) {
  const generation = item.generation ?? batchGeneration;
  if (generation > reporting.generation)
    throw new StoreAdapterError({ message: 'Unknown item generation' });
  if (item.kind === 'job' || (item.kind === 'failure' && item.key.startsWith('job:')))
    return generation;
  return generation < (reporting.completedGeneration ?? 0) ? undefined : generation;
}

function publishedItemKey(item: ItemObservation) {
  if (item.kind === 'failure') return item.key;
  if (item.kind === 'job') return `job:${item.value.intent.id}`;
  return `${item.kind}:${item.value.number}`;
}

function hasCurrentOrNewerVersion(
  previous: ItemFreshness | undefined,
  generation: number,
  sequence: number
) {
  return (
    previous &&
    (previous.generation > generation ||
      (previous.generation === generation && previous.sequence >= sequence))
  );
}

function publishedFreshness(
  item: ItemObservation,
  generation: number,
  previous: ItemFreshness | undefined
) {
  return {
    generation,
    sequence: item.sequence,
    attemptedAt: item.at,
    ...(item.kind === 'failure'
      ? { observedAt: previous?.observedAt, failedAt: item.at, error: item.error }
      : { observedAt: item.at }),
  };
}

function mergePullAssociations(before: PullObservation | undefined, current: PullObservation) {
  return {
    ...current,
    linkedIssues: [...new Set([...(before?.linkedIssues ?? []), ...current.linkedIssues])],
    crossReferencedIssues: [
      ...new Set([...(before?.crossReferencedIssues ?? []), ...current.crossReferencedIssues]),
    ],
  };
}

function retainVerifiedEdges(
  edges: Facts['verifiedPrBases'],
  before: (number: number) => PullObservation | undefined,
  after: (number: number) => PullObservation | undefined
) {
  return edges?.filter((edge) =>
    [edge.base, edge.tip].every((number) => {
      const previous = before(number);
      const current = after(number);
      return previous?.head === current?.head && previous?.base === current?.base;
    })
  );
}

/** The scheduler publishes only facts it has completely observed, independent of later planning. */
export function sqliteScheduleObservations(
  directory: string,
  time: import('@wallpaperdb/factory-capabilities/job').Time
): import('@wallpaperdb/factory-capabilities/plan').ScheduleObservations {
  const store = sqliteObservations(directory);
  return {
    publish: (snapshot) => Effect.flatMap(time.now(), (now) => store.jobs(snapshot.jobs, now)),
  };
}
