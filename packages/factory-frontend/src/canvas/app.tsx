import { useState } from 'react';
import type { Action, WorkItem } from '@wallpaperdb/factory-http-contract';
import { FactoryActivity } from './activity.js';
import { FactoryClient } from './client.js';
import { useFactory } from './use-factory.js';
import { Canvas } from './canvas.js';
import type { TitleMode, RelationshipMode } from './geometry-types.js';
import { subject } from './model.js';
import { SourceCoverage } from './sources.js';
import { CommandFeedback } from './feedback.js';
import { Controls, Details, Panel, Plan } from './panels.js';
import { PlanningNotice, planningResumeBlocked } from './planning-notice.js';
import { Start } from './start.js';
export function FactoryApp({ client: provided }: { client?: FactoryClient }) {
  const [client] = useState(() => provided ?? new FactoryClient());
  const factory = useFactory(client),
    board = factory.board;
  const [panel, setPanel] = useState<'settings' | 'start' | 'plan' | 'details' | 'cancel'>();
  const [selected, setSelected] = useState<WorkItem['id']>();
  const [cancelAction, setCancelAction] = useState<Action>();
  const [native, setNative] = useState(false);
  const [titleMode, setTitleMode] = useState<TitleMode>(() =>
    new URLSearchParams(location.search).get('titles') === 'wrap'
      ? 'wrap'
      : new URLSearchParams(location.search).get('titles') === 'expand'
        ? 'expand'
        : 'ellipsis'
  );
  const [reach, setReach] = useState<RelationshipMode>(() =>
    new URLSearchParams(location.search).get('reach') === 'all'
      ? 'all'
      : new URLSearchParams(location.search).get('reach') === 'transitive'
        ? 'transitive'
        : 'direct'
  );
  const item = selected && board ? board.entities.items[selected] : undefined;
  const close = () => setPanel(undefined);
  const busy = factory.commandsBlocked;
  const command = (selected: WorkItem, action: Action) => {
    setSelected(selected.id);
    if (action.kind === 'cancel') {
      setCancelAction(action);
      setPanel('cancel');
      return;
    }
    if (action.kind === 'resume' || action.kind === 'retry')
      void factory.submit(action, { kind: action.kind, payload: {} });
  };
  const configure = board?.meta.factory.actionIds
    .map((id) => board.entities.actions[id])
    .find((a) => a?.kind === 'configure');
  function renderRefreshBanner() {
    if (!(factory.error && factory.activityRefresh.failures >= 3)) return null;
    return (
      <div className="fc-banner" role="alert">
        {factory.error}.{' '}
        {board
          ? 'Showing last-known board. Commands are disabled.'
          : 'The factory service may be unavailable.'}{' '}
        <button type="button" onClick={factory.refresh}>
          Refresh
        </button>
      </div>
    );
  }

  function renderSettings() {
    if (!board || panel !== 'settings') return null;
    return (
      <Controls board={board} factory={factory} close={close}>
        <label>
          Long names
          <select
            aria-label="Long name behavior"
            value={titleMode}
            onChange={(e) =>
              setTitleMode(
                e.target.value === 'wrap'
                  ? 'wrap'
                  : e.target.value === 'expand'
                    ? 'expand'
                    : 'ellipsis'
              )
            }
          >
            <option value="wrap">Wrap</option>
            <option value="ellipsis">Ellipsis + tooltip</option>
            <option value="expand">Expand in place</option>
          </select>
        </label>
        <label>
          Relationships
          <select
            aria-label="Relationship depth"
            value={reach}
            onChange={(e) =>
              setReach(
                e.target.value === 'all'
                  ? 'all'
                  : e.target.value === 'transitive'
                    ? 'transitive'
                    : 'direct'
              )
            }
          >
            <option value="direct">Direct only</option>
            <option value="transitive">Transitive, no parent highlight</option>
            <option value="all">Transitive + parents</option>
          </select>
        </label>
        <label>
          T3 links
          <select
            aria-label="T3 link destination"
            value={native ? 'native' : 'web'}
            onChange={(e) => setNative(e.target.value === 'native')}
          >
            <option value="web">Website</option>
            <option value="native">Native app</option>
          </select>
        </label>
        <SourceCoverage board={board} observedAt={factory.observedAt} refresh={factory.refresh} />
      </Controls>
    );
  }

  function renderStart() {
    if (!board || panel !== 'start') return null;
    return (
      <Start
        key={selected ?? 'search'}
        initialQuery={item ? String(subject(board, item)?.number ?? '') : ''}
        client={client}
        factory={factory}
        close={close}
      />
    );
  }

  function renderPlan() {
    if (!board || panel !== 'plan') return null;
    return (
      <Plan
        native={native}
        key={`${board.meta.currentPlanId}:${board.meta.currentPlanId ? board.entities.plans[board.meta.currentPlanId]?.version : ''}`}
        board={board}
        client={client}
        factory={factory}
        close={close}
      />
    );
  }

  function renderDetails() {
    if (!board || panel !== 'details') return null;
    return item ? (
      <Details
        board={board}
        item={item}
        client={client}
        factory={factory}
        close={close}
        native={native}
      />
    ) : (
      <Panel name="Work item details" close={close}>
        <p>This work item is no longer on the board.</p>
      </Panel>
    );
  }

  function renderCancel() {
    if (!board || panel !== 'cancel' || !item) return null;
    return (
      <Panel name="Cancel job" close={close}>
        <p>Cancel this job? Its admission remains consumed.</p>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            if (cancelAction) void factory.submit(cancelAction, { kind: 'cancel', payload: {} });
            close();
          }}
        >
          Confirm cancellation
        </button>
      </Panel>
    );
  }

  const panels = (
    <>
      {renderRefreshBanner()}
      {!panel && <CommandFeedback factory={factory} />}
      {renderSettings()}
      {renderStart()}
      {renderPlan()}
      {renderDetails()}
      {renderCancel()}
    </>
  );
  return board ? (
    <Canvas
      key={board.scopeId}
      board={board}
      activityRefresh={factory.activityRefresh}
      native={native}
      titleMode={titleMode}
      reach={reach}
      busy={busy}
      notice={<PlanningNotice board={board} factory={factory} native={native} />}
      onSettings={() => setPanel(panel === 'settings' ? undefined : 'settings')}
      onPlan={() => setPanel(panel === 'plan' ? undefined : 'plan')}
      onStartIssue={() => {
        setSelected(undefined);
        setPanel(panel === 'start' ? undefined : 'start');
      }}
      canConfigure={configure?.availability.state === 'available' && !planningResumeBlocked(board)}
      onPause={() => {
        if (configure)
          void factory.submit(configure, {
            kind: 'configure',
            payload: {
              paused: !board.meta.factory.paused,
              concurrency: board.meta.factory.concurrency.limit,
              admissionAllowance: board.meta.factory.admission.limit,
            },
          });
      }}
      onDetails={(i) => {
        setSelected(i.id);
        setPanel('details');
      }}
      onStart={(i) => {
        setSelected(i.id);
        setPanel('start');
      }}
      onCommand={command}
    >
      {panels}
    </Canvas>
  ) : (
    <main className="cc-app">
      <header className="cc-toolbar">
        <strong>Factory</strong>
        <FactoryActivity paused={false} refresh={factory.activityRefresh} />
      </header>
      <p className="cc-empty" role="status">
        Loading factory board…
      </p>
      {panels}
    </main>
  );
}
