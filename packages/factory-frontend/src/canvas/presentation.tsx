import type { Action, WorkItem } from '@wallpaperdb/factory-http-contract';
import type { Board, PullRequest } from './model.js';
export function External({
  href,
  children,
}: {
  href: string | null | undefined;
  children: React.ReactNode;
}) {
  // Only resolved links are accepted; provider text never supplies executable URLs.
  if (!href || !/^(https?:|t3code:|t3-thread:)/i.test(href)) return <span>{children}</span>;
  return (
    <a href={href} target="_blank" rel="noreferrer">
      {children} ↗
    </a>
  );
}
export function Threads({
  board,
  item,
  native = false,
}: {
  board: Board;
  item: WorkItem;
  native?: boolean;
}) {
  return (
    <>
      {item.threadIds.map((id) => {
        const thread = board.entities.threads[id];
        if (thread?.metadata.state !== 'known') return <span key={id}>T3 unavailable</span>;
        if (thread.association.state !== 'confirmed')
          return <span key={id}>T3 association {thread.association.state}</span>;
        return <ThreadLink key={id} thread={thread} native={native} />;
      })}
    </>
  );
}
export function ThreadLink({
  thread,
  native = false,
  label,
}: {
  thread: Board['entities']['threads'][keyof Board['entities']['threads']];
  native?: boolean;
  label?: string;
}) {
  if (thread.metadata.state !== 'known') return <span>{label ?? 'T3'} unavailable</span>;
  const meta = thread.metadata.value;
  const href = native ? (meta.nativeUrl ?? meta.webUrl) : (meta.webUrl ?? meta.nativeUrl);
  if (!href)
    return (
      <span>
        {label ?? 'T3'} link unavailable · {meta.title}
      </span>
    );
  return <External href={href}>{label ?? `T3 · ${meta.title}`}</External>;
}
export function comparisonLabel(
  pr: PullRequest,
  comparison: { headOid: string; baseOid: string | null; baseRef: string | null }
): string;
export function comparisonLabel(
  pr: PullRequest,
  comparison: { headOid: string; baseOid: string | null; baseRef: string | null }
) {
  if (pr.metadata.state !== 'known') return 'Current comparison unavailable';
  const current = pr.metadata.value.comparison;
  if (
    current.headOid !== comparison.headOid ||
    (comparison.baseOid !== null && current.baseOid !== comparison.baseOid) ||
    (comparison.baseRef !== null && current.baseRef !== comparison.baseRef)
  )
    return 'Previous comparison';
  return comparison.baseOid === null
    ? 'Head-only evidence; tested base unknown'
    : 'Current comparison';
}
export function checkHeadLabel(pr: PullRequest, comparison: { headOid: string }) {
  if (pr.metadata.state !== 'known' || !pr.metadata.value.comparison.headOid)
    return 'Current head unavailable';
  if (!comparison.headOid) return 'Checked head unknown';
  return pr.metadata.value.comparison.headOid === comparison.headOid
    ? 'Current head'
    : 'Previous head';
}
export function Checks({ pr }: { pr: PullRequest }) {
  if (pr.checks.state !== 'known') return <span className="fc-muted">Checks unknown</span>;
  const checks = pr.checks.value,
    qualifier = checkHeadLabel(pr, checks.comparison);
  return (
    <fieldset className="fc-checks" aria-label={`Checks: ${checks.state}. ${qualifier}`}>
      {checks.groups.map((group) => (
        <External key={group.id} href={group.url}>
          <span
            className={`fc-check fc-check-${qualifier === 'Current head' ? group.state : 'unknown'}`}
            title={`${group.name}: ${group.state}, ${group.completed}/${group.total}, ${group.requirement}. ${qualifier}`}
          >
            {group.state === 'passed' ? '✓' : group.state === 'failed' ? '×' : '◷'}
          </span>
        </External>
      ))}
      {qualifier !== 'Current head' && <span className="fc-muted">{qualifier}</span>}
      {!checks.complete && <span>Partial checks</span>}
    </fieldset>
  );
}
export function Reviews({ board, pr }: { board: Board; pr: PullRequest }) {
  if (pr.reviews.state !== 'known') return <span>Reviews unknown</span>;
  const reviews = pr.reviews.value;
  const qualifier = comparisonLabel(pr, reviews.comparison);
  return (
    <span
      className="fc-reviewers"
      title={`${reviews.state}. ${comparisonLabel(pr, reviews.comparison)}${reviews.complete ? '' : '. Partial reviews'}`}
    >
      {reviews.reviewers.map((r) => {
        const user = board.entities.users[r.userId];
        return (
          <span key={r.userId} title={`${user?.login ?? 'Unknown reviewer'}: ${r.state}`}>
            {user?.avatarUrl && /^https?:/i.test(user.avatarUrl) ? (
              <img src={user.avatarUrl} alt={user.login} />
            ) : (
              <span className="fc-avatar">{(user?.login ?? '?').slice(0, 1)}</span>
            )}
          </span>
        );
      })}
      {reviews.state}
      {qualifier !== 'Current comparison' && <span className="fc-muted">{qualifier}</span>}
    </span>
  );
}
export const retryExplanation =
  'Retry starts with fresh context and a clean checkout at the original base. The previous attempt is retained.';
export function actionLabel(board: Board, item: WorkItem, action: Action) {
  const names = {
    configure: 'Configure factory',
    start: 'Start issue',
    resume: 'Resume job',
    retry: 'Retry',
    cancel: 'Cancel job',
    'preview-plan': 'Generate plan preview',
    'acknowledge-planning-failures': 'Acknowledge seen',
  };
  const name = names[action.kind];
  if (item.actionIds.filter((id) => board.entities.actions[id]?.kind === action.kind).length < 2)
    return name;
  const job = Object.values(board.entities.jobs).find((job) => job.id === action.targetId);
  return job ? `${name}: ${job.stage} · ${job.progress}` : name;
}
