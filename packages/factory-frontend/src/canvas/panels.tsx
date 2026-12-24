import { StartupPermissions } from './permissions.js';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type {
  Action,
  FactoryV2ItemDetails,
  FactoryV2PlanDetails,
  WorkItem,
} from '@wallpaperdb/factory-http-contract';
import type { FactoryClient } from './client.js';
import type { Factory } from './use-factory.js';
import { CommandFeedback } from './feedback.js';
import { planningResumeBlocked } from './planning-notice.js';
import {
  ExecutionControls,
  ExecutionSummary,
  inheritedExecution,
  sameExecution,
} from './execution-controls.js';
import {
  type Board,
  type Issue,
  type PullRequest,
  subject,
  title,
  metadataIssue,
  issueIds,
} from './model.js';
import { IgnoredCiChecks } from './ignored-ci-checks.js';
import {
  Checks,
  External,
  Reviews,
  Threads,
  checkHeadLabel,
  actionLabel,
  retryExplanation,
  ThreadLink,
} from './presentation.js';
export function Panel({
  name,
  close,
  children,
  feedback,
}: {
  name: string;
  close: () => void;
  children: ReactNode;
  feedback?: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    const opener = document.activeElement;
    const dialog = ref.current;
    dialog?.show();
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeRef.current();
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => {
      window.removeEventListener('keydown', closeOnEscape);
      dialog?.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);
  return (
    <dialog
      className={`fc-dialog cc-floating ${name === 'Factory controls' ? 'cc-settings' : name === 'Start an issue' ? 'cc-start' : 'cc-plan'}`}
      ref={ref}
      aria-label={name}
      onCancel={close}
    >
      <header className="cc-floating-title">
        <strong>{name === 'Factory controls' ? 'Settings' : name}</strong>
        <button type="button" onClick={close} aria-label={`Close ${name}`}>
          ×
        </button>
      </header>
      {children}
      {feedback}
    </dialog>
  );
}
export function ActionButton({
  action,
  busy,
  label,
  onClick,
}: {
  action: Action | undefined;
  busy: boolean;
  label: string;
  onClick: () => void;
}) {
  if (!action) return null;
  const reason =
    action.availability.state === 'available'
      ? ''
      : action.availability.reasons.map((r) => r.message).join(' ');
  return (
    <button
      type="button"
      disabled={busy || action.availability.state !== 'available'}
      title={reason}
      onClick={onClick}
    >
      {label}
    </button>
  );
}
function controlsSubmission({
  board,
  base,
  baseScope,
  paused,
  commandsBlocked,
}: {
  board: Board;
  base: Board['meta']['factory'];
  baseScope: Board['scopeId'];
  paused: boolean;
  commandsBlocked: boolean;
}) {
  const stale = baseScope !== board.scopeId || base.version !== board.meta.factory.version;
  const planningBlocked = planningResumeBlocked(board);
  const resumeBlocked = planningBlocked && !paused;
  const action = base.actionIds
    .map((id) => board.entities.actions[id])
    .find((a) => a?.kind === 'configure');
  const submitAction = stale || resumeBlocked ? undefined : action;
  return {
    stale,
    planningBlocked,
    submitAction,
    applyDisabled: submitAction?.availability.state !== 'available' || commandsBlocked,
  };
}
export function Controls({
  board,
  factory,
  close,
  children,
}: {
  board: Board;
  factory: Factory;
  close: () => void;
  children?: ReactNode;
}) {
  const [base] = useState(board.meta.factory);
  const [baseScope] = useState(board.scopeId);
  const [execution, setExecution] = useState(base.execution ?? inheritedExecution);
  const [ignoredCiChecks, setIgnoredCiChecks] = useState(base.ignoredCiChecks ?? []);
  const observedChecks = useMemo(
    () =>
      [
        ...new Set(
          Object.values(board.entities.pullRequests).flatMap((pr) =>
            pr.checks.state === 'known' ? pr.checks.value.groups.map((group) => group.name) : []
          )
        ),
      ].sort(),
    [board.entities.pullRequests]
  );
  const [paused, setPaused] = useState(base.paused);
  const [concurrency, setConcurrency] = useState(
    base.concurrency.limit.kind === 'limited' ? String(base.concurrency.limit.maximum) : ''
  );
  const [allowance, setAllowance] = useState(
    base.admission.limit.kind === 'limited' ? String(base.admission.limit.maximum) : ''
  );
  const [error, setError] = useState('');
  const { stale, planningBlocked, submitAction, applyDisabled } = controlsSubmission({
    board,
    base,
    baseScope,
    paused,
    commandsBlocked: factory.commandsBlocked,
  });
  return (
    <Panel name="Factory controls" close={close} feedback={<CommandFeedback factory={factory} />}>
      {board.meta.factory.permissions && (
        <StartupPermissions report={board.meta.factory.permissions} />
      )}
      {children}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          setError('');
          const limit = (value: string) => {
            if (!value.trim()) return { kind: 'unlimited' } as const;
            const maximum = Number(value);
            if (!Number.isSafeInteger(maximum) || maximum <= 0)
              throw new Error('Limits must be positive whole numbers. Leave blank for unlimited.');
            return { kind: 'limited', maximum } as const;
          };
          try {
            if (submitAction)
              void factory.submit(submitAction, {
                kind: 'configure',
                payload: {
                  paused,
                  concurrency: limit(concurrency),
                  admissionAllowance: limit(allowance),
                  ignoredCiChecks,
                  ...(sameExecution(execution, base.execution ?? inheritedExecution)
                    ? {}
                    : { execution }),
                },
              });
          } catch (e) {
            setError(String(e));
          }
        }}
      >
        <label>
          <input type="checkbox" checked={paused} onChange={(e) => setPaused(e.target.checked)} />{' '}
          Pause new admissions
        </label>
        <p>Existing jobs continue when admissions are paused.</p>
        {planningBlocked && (
          <p>
            Acknowledge the planning failures before resuming. You can still edit limits while
            paused.
          </p>
        )}
        <label>
          Concurrency
          <input
            inputMode="numeric"
            value={concurrency}
            onChange={(e) => setConcurrency(e.target.value)}
          />
        </label>
        <p>{board.meta.factory.concurrency.occupied} active. Blank means unlimited.</p>
        <label>
          Admission allowance
          <input
            inputMode="numeric"
            value={allowance}
            onChange={(e) => setAllowance(e.target.value)}
          />
        </label>
        <p>
          {board.meta.factory.admission.consumed} distinct admissions consumed. Cancelling does not
          restore allowance.
        </p>
        <ExecutionControls
          settings={execution}
          catalog={base.executionCatalog}
          change={setExecution}
        />
        <IgnoredCiChecks
          names={observedChecks}
          rules={ignoredCiChecks}
          change={setIgnoredCiChecks}
        />
        {stale && (
          <p role="alert">
            Factory controls changed while editing. Close and reopen to edit the latest values.
          </p>
        )}
        {error && <p role="alert">{error}</p>}
        <button type="submit" disabled={applyDisabled}>
          Apply controls
        </button>
      </form>
    </Panel>
  );
}
export function Details({
  board,
  item,
  client,
  factory,
  close,
  native,
}: {
  board: Board;
  item: WorkItem;
  client: FactoryClient;
  factory: Factory;
  close: () => void;
  native: boolean;
}) {
  const [details, setDetails] = useState<FactoryV2ItemDetails>(),
    [error, setError] = useState('');
  const { id: itemId, version: itemVersion } = item;
  useEffect(() => {
    const controller = new AbortController();
    let current = true;
    setDetails(undefined);
    setError('');
    void client
      .details({ id: itemId, version: itemVersion }, controller.signal)
      .then((data) => {
        if (current) setDetails(data);
      })
      .catch((e) => {
        if (current) setError(String(e));
      });
    return () => {
      current = false;
      controller.abort();
    };
  }, [client, itemId, itemVersion]);
  const entity = subject(board, item),
    pr =
      item.subject.kind === 'pull-request'
        ? board.entities.pullRequests[item.subject.pullRequestId]
        : undefined;
  const issue = metadataIssue(board, item);
  return (
    <Panel name="Work item details" close={close} feedback={<CommandFeedback factory={factory} />}>
      <h3>{title(entity)}</h3>
      <p>
        <External href={entityMetadataHref(entity)}>#{entity?.number}</External> ·{' '}
        {item.status.label}
      </p>
      {issue && (
        <section>
          <h3>Admission eligibility: {issue.eligibility.state}</h3>
          {issue.eligibility.reasons.map((r) => (
            <p key={r.code}>{r.message}</p>
          ))}
        </section>
      )}
      <DetailPrerequisites board={board} item={item} />
      <p>Human attention: {item.attention.state}</p>
      {item.attention.state !== 'none' && (
        <ul>
          {item.attention.reasons.map((r) => (
            <li key={r.code}>{r.message}</li>
          ))}
        </ul>
      )}
      {item.jobIds.map((id) => {
        const job = board.entities.jobs[id];
        return (
          job && (
            <section key={id}>
              <h3>{job.stage}</h3>
              <p>{job.progress}</p>
              <ExecutionSummary
                settings={job.executionSettings}
                observed={job.observedExecution}
                observedModel={job.observedModel}
              />
              <p>
                {job.execution.state === 'known' ? job.execution.value.state : job.execution.reason}
              </p>
              {job.startedAt && (
                <p>
                  Started <time>{job.startedAt}</time>
                </p>
              )}
              {job.question && <p>{job.question.summary}</p>}
            </section>
          )
        );
      })}
      {pr && (
        <>
          <h3>Checks</h3>
          <Checks pr={pr} />
          <h3>Reviews</h3>
          <Reviews board={board} pr={pr} />
          <p>Factory readiness: {pr.readiness.state.replaceAll('-', ' ')}</p>
          {'reasons' in pr.readiness &&
            pr.readiness.reasons.map((r) => <p key={r.code}>{r.message}</p>)}
        </>
      )}
      <VersionedDetailEvidence
        error={error}
        details={details}
        pr={pr}
        ignored={board.meta.factory.ignoredCiChecks}
      />
      <DetailActions board={board} item={item} factory={factory} native={native} />
    </Panel>
  );
}
type Relationship = Board['entities']['relationships'][keyof Board['entities']['relationships']];
type PrerequisiteRelationship = Extract<Relationship, { kind: 'prerequisite' }>;

function entityMetadataHref(entity: ReturnType<typeof subject> | undefined) {
  return entity?.metadata.state === 'known' ? entity.metadata.value.url : null;
}

function DetailPrerequisites({ board, item }: { board: Board; item: WorkItem }) {
  const issues = issueIds(item);
  const prerequisites = Object.values(board.entities.relationships).filter(
    (edge): edge is PrerequisiteRelationship =>
      edge.kind === 'prerequisite' && issues.includes(edge.dependantIssueId)
  );
  if (!prerequisites.length) return null;
  return (
    <section>
      <h3>Prerequisites</h3>
      <ul>
        {prerequisites.map((edge) => (
          <PrerequisiteRow
            key={edge.id}
            edge={edge}
            issue={board.entities.issues[edge.prerequisiteIssueId]}
          />
        ))}
      </ul>
    </section>
  );
}

function PrerequisiteRow({
  edge,
  issue,
}: {
  edge: PrerequisiteRelationship;
  issue: Issue | undefined;
}) {
  return (
    <li>
      <External href={entityMetadataHref(issue)}>
        #{issue?.number} {title(issue)}
      </External>{' '}
      · {edge.satisfaction.state}
      {'reasons' in edge.satisfaction &&
        edge.satisfaction.reasons.map((r) => <p key={r.code}>{r.message}</p>)}
    </li>
  );
}

function VersionedDetailEvidence({
  error,
  details,
  pr,
  ignored,
}: {
  error: string;
  details: FactoryV2ItemDetails | undefined;
  pr: PullRequest | undefined;
  ignored: readonly string[] | undefined;
}) {
  if (error) return <p role="alert">{error}</p>;
  if (!details) return <p role="status">Loading versioned details…</p>;
  return (
    <>
      {details.questions.map((q) => (
        <p key={`${q.jobId}:${q.id}`}>{q.text}</p>
      ))}
      <VersionedCheckRuns checks={details.checkRuns} pr={pr} ignored={ignored} />
    </>
  );
}

type VersionedChecks = FactoryV2ItemDetails['checkRuns'];
type VersionedCheck = Extract<VersionedChecks, { state: 'known' }>['value'][number];

function VersionedCheckRuns({
  checks,
  pr,
  ignored,
}: {
  checks: VersionedChecks;
  pr: PullRequest | undefined;
  ignored: readonly string[] | undefined;
}) {
  if (checks.state !== 'known') return <p>Check runs unavailable: {checks.reason}</p>;
  return (
    <ul>
      {checks.value.map((run) => (
        <VersionedCheckRow key={run.id} run={run} pr={pr} ignored={ignored} />
      ))}
    </ul>
  );
}

function VersionedCheckRow({
  run,
  pr,
  ignored,
}: {
  run: VersionedCheck;
  pr: PullRequest | undefined;
  ignored: readonly string[] | undefined;
}) {
  return (
    <li>
      <External href={run.url}>{run.name}</External> · {run.state} ·{' '}
      {ignored?.includes(run.name) && 'Ignored for CI · '}
      {versionedComparisonLabel(pr, run.comparison)}
    </li>
  );
}

function versionedComparisonLabel(
  pr: PullRequest | undefined,
  comparison: VersionedCheck['comparison']
) {
  if (pr) return checkHeadLabel(pr, comparison);
  const base = comparison.baseOid?.slice(0, 7) ?? 'unknown';
  return `Head ${comparison.headOid.slice(0, 7)} · base ${base}`;
}

function detailCommand(kind: Action['kind']): kind is 'resume' | 'retry' | 'cancel' {
  return kind === 'resume' || kind === 'retry' || kind === 'cancel';
}

function DetailActions({
  board,
  item,
  factory,
  native,
}: {
  board: Board;
  item: WorkItem;
  factory: Factory;
  native: boolean;
}) {
  return (
    <>
      {item.actionIds.some((id) => board.entities.actions[id]?.kind === 'retry') && (
        <p>{retryExplanation}</p>
      )}
      <div className="fc-panel-actions">
        <Threads board={board} item={item} native={native} />
        {item.actionIds.map((id) => {
          const action = board.entities.actions[id];
          if (!action || !detailCommand(action.kind)) return null;
          const kind = action.kind;
          return (
            <ActionButton
              key={id}
              action={action}
              busy={factory.commandsBlocked}
              label={actionLabel(board, item, action)}
              onClick={() => void factory.submit(action, { kind, payload: {} })}
            />
          );
        })}
      </div>
    </>
  );
}

export function Plan({
  board,
  client,
  factory,
  close,
  native,
}: {
  native: boolean;
  board: Board;
  client: FactoryClient;
  factory: Factory;
  close: () => void;
}) {
  const [data, setData] = useState<FactoryV2PlanDetails>(),
    [error, setError] = useState('');
  const id = board.meta.currentPlanId;
  useEffect(() => {
    const controller = new AbortController();
    let current = true;
    setData(undefined);
    setError('');
    if (id)
      void client
        .plan(id, controller.signal)
        .then((result) => {
          if (current) setData(result);
        })
        .catch((e) => {
          if (current) setError(String(e));
        });
    return () => {
      current = false;
      controller.abort();
    };
  }, [client, id]);
  const action = board.meta.factory.actionIds
    .map((a) => board.entities.actions[a])
    .find((a) => a?.kind === 'preview-plan');
  return (
    <Panel name="Plan preview" close={close} feedback={<CommandFeedback factory={factory} />}>
      <p>This proposal is advisory. Generating it does not start work.</p>
      <ActionButton
        action={action}
        busy={factory.commandsBlocked}
        label="Generate plan preview"
        onClick={() => {
          if (action) void factory.submit(action, { kind: 'preview-plan', payload: {} });
        }}
      />
      {error && <p role="alert">{error}</p>}
      {!id && <p>No plan preview yet.</p>}
      {id && !data && !error && <p role="status">Loading plan…</p>}
      {renderPlanAttempt(data, native)}
    </Panel>
  );
}

function renderPlanAttempt(data: FactoryV2PlanDetails | undefined, native: boolean) {
  if (!data?.attempt) return null;
  const { attempt, entities } = data;
  const plannerThread = attempt.threadId ? entities.threads[attempt.threadId] : undefined;
  return (
    <>
      <h3>{attempt.phase}</h3>
      <p>{attempt.progress}</p>
      <ExecutionSummary settings={attempt.executionSettings} observed={attempt.observedExecution} />
      <p>Applicability: {attempt.applicability}</p>
      <p>
        Started {attempt.startedAt}
        {attempt.deadline !== null && <> · Model deadline {attempt.deadline}</>}
      </p>
      {plannerThread && <ThreadLink thread={plannerThread} native={native} label="Planner in T3" />}
      {attempt.result && renderPlanResult(attempt.result, entities.issues)}
    </>
  );
}

function renderPlanResult(
  result: NonNullable<FactoryV2PlanDetails['attempt']['result']>,
  issues: FactoryV2PlanDetails['entities']['issues']
) {
  const issueName = (id: Issue['id']) => {
    const issue = issues[id];
    return issue ? `#${issue.number} ${title(issue)}` : 'Issue unavailable';
  };
  return (
    <>
      <h3>Deferred</h3>
      {result.deferred.length ? (
        result.deferred.map((s) => (
          <p key={s.issueId}>
            {issueName(s.issueId)} · {s.reason}
          </p>
        ))
      ) : (
        <p>None</p>
      )}
      <h3>Rejected</h3>
      {result.rejected.length ? (
        result.rejected.map((s) => (
          <p key={s.issueId}>
            {issueName(s.issueId)} · {s.reason}
          </p>
        ))
      ) : (
        <p>None</p>
      )}
    </>
  );
}
