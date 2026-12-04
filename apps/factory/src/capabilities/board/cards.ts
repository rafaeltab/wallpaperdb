import { type ProjectionContext, gh } from './context.js';
import type { ItemDetails, Job, Maintenance, PullRequest, StatusCode, WorkItem } from './model.js';
import { attention, factoryStatus, providerStatus } from './status.js';
import { entity, issueId, pullId, unknown } from './values.js';
import { currentQuestion } from './jobs.js';
export function populateCards(context: ProjectionContext) {
  const { tables, details, input, facts } = context;
  function card(subject: WorkItem['subject'], section: WorkItem['section'], jobs: Job[]) {
    const pid = subject.kind === 'pull-request' ? subject.pullRequestId : null;
    const maintenance = Object.values(tables.maintenance).filter((m) => m.pullRequestId === pid);
    const pr = pid ? tables.pullRequests[pid] : undefined;
    const code = cardStatus(context, subject, jobs, maintenance, pr);
    const id = `item:${pid ?? (subject.kind === 'issue' ? subject.issueId : 'unknown')}` as const;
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
      attention: attention(code),
      jobIds: jobs.map((j) => j.id),
      maintenanceIds: maintenance.map((m) => m.id),
      threadIds: cardThreadIds(context, subject, pid, jobs, maintenance),
      actionIds: [],
    });
    tables.items[id] = item;
    details[id] = cardDetails(context, item, pid, jobs);
  }
  for (const pr of Object.values(tables.pullRequests)) {
    const jobs = Object.values(tables.jobs).filter((j) => j.pullRequestId === pr.id);
    const raw = facts?.pullRequests.find((p) => p.number === pr.number);
    if (
      pr.readiness.state === 'landed' &&
      jobs.every((j) => !j.occupiesCapacity) &&
      !Object.values(tables.maintenance).some(
        (m) => m.pullRequestId === pr.id && m.occupiesCapacity
      )
    )
      continue;
    if (
      raw?.state !== 'OPEN' &&
      !jobs.some(
        (j) =>
          j.occupiesCapacity || (!j.cancelled && !!j.question) || j.activity === 'manual-recovery'
      ) &&
      !Object.values(tables.maintenance).some((m) => m.pullRequestId === pr.id)
    )
      continue;
    const associated = [
      ...new Set(
        Object.values(tables.relationships).flatMap((r) =>
          r.kind === 'issue-pr' && r.pullRequestId === pr.id && r.ownership === 'confirmed'
            ? [r.issueId]
            : []
        )
      ),
    ];
    card(
      {
        kind: 'pull-request',
        pullRequestId: pr.id,
        issueIds: associated,
        metadataIssueId: associated.length === 1 ? associated[0] : null,
      },
      'in-review',
      jobs
    );
  }
  for (const i of Object.values(tables.issues)) {
    const jobs = Object.values(tables.jobs).filter((j) => j.issueId === i.id && !j.pullRequestId);
    const linked = Object.values(tables.items).some(
      (c) => c.subject.kind === 'pull-request' && c.subject.issueIds.includes(i.id)
    );
    if (linked && jobs.length === 0) continue;
    if (jobs.some((j) => !j.cancelled)) card({ kind: 'issue', issueId: i.id }, 'working', jobs);
    else if (
      facts?.issues.some((raw) => raw.number === i.number && raw.candidate && raw.open) &&
      !input.state.admissions.some((a) => a.issue === i.number)
    )
      card({ kind: 'issue', issueId: i.id }, 'planned', []);
  }
}

function cardStatus(
  context: ProjectionContext,
  subject: WorkItem['subject'],
  jobs: readonly Job[],
  maintenance: readonly Maintenance[],
  pr: PullRequest | undefined
): StatusCode {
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
    return provider;
  return automatic ?? provider ?? issueCardStatus(context, subject);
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
  if (!pr || pr.metadata.state !== 'known' || !head) return false;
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

function issueCardStatus(context: ProjectionContext, subject: WorkItem['subject']): StatusCode {
  if (subject.kind !== 'issue') return 'unknown';
  return context.tables.issues[subject.issueId].eligibility.state === 'allowed'
    ? 'ready'
    : 'blocked';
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
  const publications = context.input.jobs
    .flatMap((job) => {
      if (job.kind !== 'job' || job.delivery?.pr?.kind !== 'found') return [];
      const publication = job.delivery.pr;
      const at =
        context.input.observations.items?.[`job:${job.intent.id}`]?.observedAt ??
        context.input.observations.jobsObservedAt ??
        context.input.observations.observedAt;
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
