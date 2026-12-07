import { type ProjectionContext, gh } from './context.js';
import type {
  IssueId,
  ItemDetails,
  Job,
  Maintenance,
  PullRequest,
  StatusCode,
  WorkItem,
} from './model.js';
import { attention, factoryStatus, providerStatus } from './status.js';
import { entity, issueId, pullId, unknown } from './values.js';
import { currentQuestion } from './jobs.js';
export function populateCards(context: ProjectionContext) {
  const jobs = Object.values(context.tables.jobs);
  const linkedIssues = populatePullCards(context, jobs);
  populateIssueCards(context, jobs, linkedIssues);
}

function populatePullCards(context: ProjectionContext, jobs: readonly Job[]) {
  const { tables, facts } = context;
  const maintenance = Object.values(tables.maintenance);
  const linkedIssues = new Set<IssueId>();
  for (const pr of Object.values(tables.pullRequests)) {
    const owners = jobs.filter((job) => job.pullRequestId === pr.id);
    const work = maintenance.filter((entry) => entry.pullRequestId === pr.id);
    const raw = facts?.pullRequests.find((pull) => pull.number === pr.number);
    if (!showsPullCard(pr, raw?.state === 'OPEN', owners, work)) continue;
    const associated = [
      ...new Set(
        Object.values(tables.relationships).flatMap((relationship) =>
          relationship.kind === 'issue-pr' &&
          relationship.pullRequestId === pr.id &&
          relationship.ownership === 'confirmed'
            ? [relationship.issueId]
            : []
        )
      ),
    ];
    writeCard(
      context,
      {
        kind: 'pull-request',
        pullRequestId: pr.id,
        issueIds: associated,
        metadataIssueId: associated.length === 1 ? associated[0] : null,
      },
      'in-review',
      owners,
      work
    );
    for (const issue of associated) linkedIssues.add(issue);
  }
  return linkedIssues;
}

function showsPullCard(
  pull: PullRequest,
  open: boolean,
  jobs: readonly Job[],
  maintenance: readonly Maintenance[]
) {
  if (pull.readiness.state === 'landed')
    return (
      jobs.some((job) => job.occupiesCapacity) || maintenance.some((work) => work.occupiesCapacity)
    );
  return open || maintenance.length > 0 || jobs.some(jobNeedsPullCard);
}

function jobNeedsPullCard(job: Job) {
  return job.occupiesCapacity || job.activity === 'manual-recovery' || hasUncancelledQuestion(job);
}

function hasUncancelledQuestion(job: Job) {
  return !job.cancelled && !!job.question;
}

function populateIssueCards(
  context: ProjectionContext,
  jobs: readonly Job[],
  linkedIssues: ReadonlySet<IssueId>
) {
  const { tables, input, facts } = context;
  for (const issue of Object.values(tables.issues)) {
    const owners = jobs.filter((job) => job.issueId === issue.id && !job.pullRequestId);
    if (linkedIssues.has(issue.id) && owners.length === 0) continue;
    const subject = { kind: 'issue', issueId: issue.id } as const;
    if (owners.some((job) => !job.cancelled)) writeCard(context, subject, 'working', owners, []);
    else if (
      facts?.issues.some((raw) => raw.number === issue.number && raw.candidate && raw.open) &&
      !input.state.admissions.some((admission) => admission.issue === issue.number)
    )
      writeCard(context, subject, 'planned', [], []);
  }
}

function writeCard(
  context: ProjectionContext,
  subject: WorkItem['subject'],
  section: WorkItem['section'],
  jobs: readonly Job[],
  maintenance: readonly Maintenance[]
) {
  const pid = subject.kind === 'pull-request' ? subject.pullRequestId : null;
  const pr = pid ? context.tables.pullRequests[pid] : undefined;
  const { code, managed } = cardStatus(context, subject, jobs, maintenance, pr);
  const id =
    `item:${subject.kind === 'pull-request' ? subject.pullRequestId : subject.issueId}` as const;
  const item = entity({
    id,
    subject,
    section,
    status: {
      code,
      label: code.replaceAll('-', ' '),
      active: cardActive(code, jobs, maintenance),
      since: null,
    },
    attention: attention(code, managed || jobs.length > 0 || maintenance.length > 0),
    jobIds: jobs.map((job) => job.id),
    maintenanceIds: maintenance.map((work) => work.id),
    threadIds: cardThreadIds(context, subject, pid, jobs, maintenance),
    actionIds: [],
  });
  context.tables.items[id] = item;
  context.details[id] = cardDetails(context, item, pid, jobs);
}

function cardStatus(
  context: ProjectionContext,
  subject: WorkItem['subject'],
  jobs: readonly Job[],
  maintenance: readonly Maintenance[],
  pr: PullRequest | undefined
): { code: StatusCode; managed: boolean } {
  const comparison = currentPublication(context, pr);
  const { mergeability, head } = comparison ?? {};
  const managed = managesCurrentComparison(context, pr, head);
  const automatic = factoryStatus(
    jobs,
    maintenance,
    hasRecoveryQuestion(context, pr),
    pr,
    mergeability,
    head
  );
  const provider = providerStatus(pr, mergeability, head, managed);
  if (
    provider &&
    (preferProviderReadiness(provider, automatic, jobs, maintenance) ||
      preferCurrentCi(provider, automatic, managed))
  )
    return { code: provider, managed };
  return { code: automatic ?? provider ?? unmanagedStatus(context, subject, pr), managed };
}

function hasRecoveryQuestion(context: ProjectionContext, pr: PullRequest | undefined) {
  if (pr?.metadata.state !== 'known') return false;
  const { url } = pr.metadata.value;
  return (
    context.input.recoveries?.some((recovery) => recovery.question && recovery.pr === url) ?? false
  );
}

function managesCurrentComparison(
  context: ProjectionContext,
  pr: PullRequest | undefined,
  head: string | undefined
) {
  if (pr?.metadata.state !== 'known' || !head) return false;
  const metadata = pr.metadata.value;
  return (
    metadata.state === 'open' &&
    context.hasManagedComparison({
      pr: pr.number,
      branch: metadata.headRef,
      head,
      target: metadata.baseRef,
    })
  );
}

function preferProviderReadiness(
  provider: StatusCode,
  automatic: StatusCode | undefined,
  jobs: readonly Job[],
  maintenance: readonly Maintenance[]
) {
  return (
    (provider === 'ready' || provider === 'landed') &&
    jobs.every((job) => !job.occupiesCapacity) &&
    maintenance.length === 0 &&
    automatic !== 'manual-recovery' &&
    automatic !== 'awaiting-answer' &&
    automatic !== 'cancelled'
  );
}

function preferCurrentCi(
  provider: StatusCode,
  automatic: StatusCode | undefined,
  managed: boolean
) {
  return (
    managed &&
    ['ci-running', 'ci-failed'].includes(provider) &&
    (!automatic || ['completion-unverified', 'ci-running'].includes(automatic))
  );
}

function unmanagedStatus(
  context: ProjectionContext,
  subject: WorkItem['subject'],
  pr: PullRequest | undefined
): StatusCode {
  if (subject.kind !== 'issue') return openPullStatus(pr);
  return context.tables.issues[subject.issueId].eligibility.state === 'allowed'
    ? 'ready'
    : 'blocked';
}

/** An open pull request with nothing outstanding is simply open or a draft. */
function openPullStatus(pr: PullRequest | undefined): StatusCode {
  if (pr?.metadata.state !== 'known' || pr.metadata.value.state !== 'open') return 'unknown';
  return pr.metadata.value.draft ? 'draft' : 'open';
}

function cardActive(code: StatusCode, jobs: readonly Job[], maintenance: readonly Maintenance[]) {
  if (['completion-unverified', 'awaiting-verification', 'unknown'].includes(code)) return false;
  return (
    jobs.some((job) => occupyingJob(job, code)) || maintenance.some((work) => work.occupiesCapacity)
  );
}

function occupyingJob(job: Job, code: StatusCode) {
  return (
    job.occupiesCapacity &&
    (code !== 'conflict' ||
      (job.execution.state === 'known' &&
        ['running', 'waiting'].includes(job.execution.value.state)))
  );
}

function cardThreadIds(
  context: ProjectionContext,
  subject: WorkItem['subject'],
  pid: PullRequest['id'] | null,
  jobs: readonly Job[],
  maintenance: readonly Maintenance[]
) {
  return [
    ...new Set([
      ...jobs.flatMap((j) => (j.threadId ? [j.threadId] : [])),
      ...maintenance.flatMap((m) => (m.threadId ? [m.threadId] : [])),
      ...Object.values(context.tables.threads)
        .filter(
          (t) =>
            t.association.state === 'confirmed' &&
            (pid
              ? t.association.pullRequestIds.includes(pid)
              : subject.kind === 'issue' && t.association.issueIds.includes(subject.issueId))
        )
        .map((t) => t.id),
    ]),
  ];
}

function cardDetails(
  context: ProjectionContext,
  item: WorkItem,
  pid: PullRequest['id'] | null,
  jobs: readonly Job[]
): ItemDetails {
  const { at, facts, itemFact } = context;
  const p = pid ? (facts?.pullRequests ?? []).find((p) => pullId(p.number) === pid) : undefined;
  return {
    itemId: item.id,
    itemVersion: item.version,
    observedAt: at,
    questions: cardQuestions(context, jobs),
    checkRuns: p?.checkRuns
      ? itemFact(`pull:${p.number}`)(
          p.checkRuns.map((c) => ({
            id: c.id,
            groupId: c.id,
            name: c.name,
            url: c.url,
            comparison: { headOid: c.head, baseOid: null, baseRef: null },
            state: c.state,
            startedAt: c.startedAt,
            completedAt: c.completedAt,
          }))
        )
      : unknown(gh, 'Check runs not observed.'),
  };
}

function cardQuestions({ input }: ProjectionContext, jobs: readonly Job[]) {
  return jobs.flatMap((j) => {
    const w = input.localWork.find((w) => w.intent && issueId(w.intent.issue) === j.issueId);
    const current = input.jobs.find(
      (status) => status.kind === 'job' && issueId(status.intent.issue) === j.issueId
    );
    const question = currentQuestion(current?.kind === 'job' ? current : undefined, w?.control);
    return question ? [{ jobId: j.id, ...question }] : [];
  });
}

function currentPublication(context: ProjectionContext, pr: PullRequest | undefined) {
  if (pr?.metadata.state !== 'known') return undefined;
  const metadata = pr.metadata.value;
  const observedAt = Date.parse(pr.metadata.observedAt);
  const { observations, jobs } = context.input;
  const items = observations.items ?? {};
  const fallback = observations.jobsObservedAt ?? observations.observedAt;
  const publications = jobs
    .flatMap((job) => {
      if (job.kind !== 'job' || job.delivery?.pr?.kind !== 'found') return [];
      const publication = job.delivery.pr;
      const at = items[`job:${job.intent.id}`]?.observedAt ?? fallback;
      return at !== undefined &&
        at >= observedAt &&
        publication.url === metadata.url &&
        publication.base === metadata.comparison.baseRef
        ? [{ at, publication }]
        : [];
    })
    .sort((a, b) => b.at - a.at);
  const head = publications[0]?.publication.commit ?? metadata.comparison.headOid;
  return {
    head,
    mergeability: publications.find(
      (p) => p.publication.commit === head && p.publication.mergeability !== undefined
    )?.publication.mergeability,
  };
}
