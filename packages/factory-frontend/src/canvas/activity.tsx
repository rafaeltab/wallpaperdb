import { useEffect, useId, useRef, useState } from 'react';
import {
  activityView,
  activityDuration,
  activityAge,
  type ActivityFacts,
} from './activity-model.js';

type ActivityView = ReturnType<typeof activityView>;

export function FactoryActivity({
  facts,
  paused,
  refresh,
}: {
  facts?: ActivityFacts;
  paused: boolean;
  refresh?: { failures: number; lastSuccess: number | null };
}) {
  const [now, setNow] = useState(Date.now);
  const [pinned, setPinned] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const anchor = useRef<HTMLFieldSetElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const hoverClose = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const id = useId();
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !anchor.current?.contains(event.target)) {
        setPinned(false);
        setHovered(false);
        setFocused(false);
        setDismissed(true);
        clearTimeout(hoverClose.current);
      }
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (anchor.current?.contains(document.activeElement)) trigger.current?.focus();
        setPinned(false);
        setDismissed(true);
      }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', key);
    return () => {
      clearInterval(timer);
      clearTimeout(hoverClose.current);
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', key);
    };
  }, []);
  const failures = refresh?.failures ?? 0;
  const view = activityView(facts, failures);
  const open = !dismissed && (pinned || hovered || focused);
  const disconnected = failures >= 3;
  const warning = disconnected || ['Status unknown', 'Needs attention'].includes(view.summary);
  const lastSuccess = refresh?.lastSuccess;
  return (
    <fieldset
      ref={anchor}
      aria-label="Factory activity"
      className={`fa-anchor ${paused ? 'fa-paused' : ''}`}
      onMouseEnter={() => {
        clearTimeout(hoverClose.current);
        setHovered(true);
        setDismissed(false);
      }}
      onMouseLeave={() => {
        hoverClose.current = setTimeout(() => setHovered(false), 450);
      }}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
    >
      <button
        ref={trigger}
        type="button"
        className={`fa-summary ${warning ? 'fa-warning' : ''}`}
        aria-expanded={open}
        aria-controls={id}
        onFocus={() => setDismissed(false)}
        onClick={() => {
          setPinned(!pinned);
          setDismissed(false);
        }}
      >
        <ActivitySummaryContent view={view} paused={paused} disconnected={disconnected} now={now} />
      </button>
      {open && (
        <ActivityDetails
          id={id}
          view={view}
          facts={facts}
          failures={failures}
          disconnected={disconnected}
          lastSuccess={lastSuccess}
          now={now}
        />
      )}
    </fieldset>
  );
}

function ActivitySummaryContent({
  view,
  paused,
  disconnected,
  now,
}: {
  view: ActivityView;
  paused: boolean;
  disconnected: boolean;
  now: number;
}) {
  const selected = disconnected ? undefined : view.selected;
  return (
    <>
      <i
        className={`fa-dot ${selected || view.summary === 'Coordinating' ? 'active' : ''} ${view.summary === 'Idle' ? 'idle' : ''}`}
        role="img"
        aria-label={paused ? 'Admissions paused' : selected ? 'Active' : view.summary}
      />
      <span>
        <b>{view.summary}</b>
      </span>
      {selected && <time>{activityDuration(selected.startedAt, now)}</time>}
    </>
  );
}

function ActivityDetails({
  id,
  view,
  facts,
  failures,
  disconnected,
  lastSuccess,
  now,
}: {
  id: string;
  view: ActivityView;
  facts?: ActivityFacts;
  failures: number;
  disconnected: boolean;
  lastSuccess?: number | null;
  now: number;
}) {
  return (
    <section id={id} className="fa-details" aria-label="Factory activity details">
      {view.unknown && (
        <p className="fa-warning">
          {view.coverageIncomplete && 'Activity coverage incomplete. '}
          {facts?.uncertainty.join(' ')}
        </p>
      )}
      {view.unresolved.length > 0 && (
        <p className="fa-warning">
          Stopped work awaiting reconciliation or manual recovery:{' '}
          {view.unresolved.map((issue) => `#${issue}`).join(', ')}
        </p>
      )}
      <div className="fa-rows">
        {view.groups.map((group) => (
          <div
            key={group.category}
            className={`fa-row ${group.count ? 'is-active' : ''}`}
            title={
              group.count
                ? group.items.map((item) => item.reason).join('. ')
                : group.unknown
                  ? 'Activity unknown'
                  : 'Inactive'
            }
          >
            <i
              className={`fa-dot ${group.count ? 'active' : ''}`}
              role="img"
              aria-label={group.count ? 'Active' : group.unknown ? 'Activity unknown' : 'Inactive'}
            />
            <b>{group.name}</b>
            {group.count > 0 && (
              <div className="fa-metric">
                <span>{group.metric}</span>
                <time>{activityDuration(group.startedAt, now)}</time>
              </div>
            )}
          </div>
        ))}
      </div>
      {!!facts?.admissionReasons.length && (
        <div className="fa-restrictions">
          <small>New work</small>
          <ul>
            {facts.admissionReasons.map((reason) => (
              <li key={reason.code}>{reason.message}</li>
            ))}
          </ul>
        </div>
      )}
      <ActivityRefreshStatus
        failures={failures}
        disconnected={disconnected}
        lastSuccess={lastSuccess}
        now={now}
      />
    </section>
  );
}

function ActivityRefreshStatus({
  failures,
  disconnected,
  lastSuccess,
  now,
}: {
  failures: number;
  disconnected: boolean;
  lastSuccess?: number | null;
  now: number;
}) {
  const lastSuccessfulRefresh =
    lastSuccess == null
      ? undefined
      : { timestamp: new Date(lastSuccess).toISOString(), age: activityAge(lastSuccess, now) };
  return (
    <footer className="fa-updated">
      {failures > 0 && (
        <span className="fa-warning">
          {disconnected ? 'Disconnected · last known data' : `Refresh failed ${failures}/3`}
        </span>
      )}
      {lastSuccessfulRefresh ? (
        <>
          <time dateTime={lastSuccessfulRefresh.timestamp}>
            {'Updated'}{' '}
            {lastSuccessfulRefresh.timestamp.replace('T', ' ').replace(/\.\d+Z$/, ' UTC')}
          </time>
          <span title={lastSuccessfulRefresh.age}>
            {activityDuration(lastSuccessfulRefresh.timestamp, now)} ago
          </span>
        </>
      ) : (
        <span>No successful refresh</span>
      )}
    </footer>
  );
}
