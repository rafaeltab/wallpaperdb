import { useEffect, useMemo, useState } from 'react';
import type { Action, FactoryV2IssueSearch } from '@wallpaperdb/factory-http-contract';
import type { FactoryClient } from './client.js';
import { CommandFeedback } from './feedback.js';
import { type Board, type Issue, title } from './model.js';
import { ActionButton, Panel } from './panels.js';
import type { Factory } from './use-factory.js';

type StartSelection = { issue: Issue; action: Action; revision: string };
type StartSearchHit = FactoryV2IssueSearch['hits'][number];
const emptyStartIndex: Pick<Board['entities'], 'issues' | 'actions'> = {
  issues: {},
  actions: {},
};

function refreshSearchSelection(
  selection: StartSelection,
  hits: readonly StartSearchHit[],
  revision: string
): StartSelection | undefined {
  const hit = hits.find((candidate) => candidate.issue.id === selection.issue.id);
  if (
    !hit ||
    hit.startAction.id !== selection.action.id ||
    hit.startAction.version !== selection.action.version
  )
    return undefined;
  return { ...selection, issue: hit.issue, revision };
}

/**
 * Board refreshes must not take the dialog's controls away from under a click. The board
 * itself proves its own actions current; only other selections wait for the repeated search.
 */
function isSelectionCurrent(
  selection: StartSelection | undefined,
  boardAction: Action | undefined,
  searchCurrent: boolean
) {
  return boardAction ? boardAction.version === selection?.action.version : searchCurrent;
}

function StartSearchResults({
  result,
  loading,
  error,
  page,
  pickedIssueId,
  refreshing,
  onPick,
  onPageChange,
}: {
  result: FactoryV2IssueSearch | undefined;
  loading: boolean;
  error: string;
  page: string | undefined;
  pickedIssueId: Issue['id'] | undefined;
  /** The results predate the current board, so their next-page token may have expired. */
  refreshing: boolean;
  onPick: (hit: StartSearchHit) => void;
  onPageChange: (page: string | undefined) => void;
}) {
  if (loading) return <p role="status">Searching…</p>;
  if (error) return <p role="alert">{error}</p>;

  const { coverage, hits = [], nextPageToken } = result ?? {};
  const coverageState = coverage?.state;
  return (
    <>
      {coverageState !== 'complete' && (
        <p>
          Search coverage {coverageState}. {coverage?.reasons.map((r) => r.message).join(' ')}
        </p>
      )}
      <ul className="fc-search">
        {hits.map((hit) => (
          <li key={hit.issue.id}>
            <button
              type="button"
              aria-pressed={pickedIssueId === hit.issue.id}
              onClick={() => onPick(hit)}
            >
              #{hit.issue.number} {title(hit.issue)}
            </button>
            <p>
              {hit.startAction.availability.state === 'available'
                ? 'Available to start'
                : hit.startAction.availability.reasons.map((r) => r.message).join(' ')}
            </p>
          </li>
        ))}
      </ul>
      {!hits.length && <p>No matching issues.</p>}
      {nextPageToken && (
        <button type="button" disabled={refreshing} onClick={() => onPageChange(nextPageToken)}>
          Next results
        </button>
      )}
      {page && (
        <button type="button" onClick={() => onPageChange(undefined)}>
          First results
        </button>
      )}
    </>
  );
}

export function Start({
  client,
  factory,
  close,
  initialQuery = '',
}: {
  initialQuery?: string;
  client: FactoryClient;
  factory: Factory;
  close: () => void;
}) {
  const [query, setQuery] = useState(initialQuery),
    [page, setPage] = useState<string>();
  const [result, setResult] = useState<FactoryV2IssueSearch>(),
    [error, setError] = useState(''),
    [loading, setLoading] = useState(true);
  const { issues, actions } = factory.board?.entities ?? emptyStartIndex;
  const indexRevision = useMemo(
    () =>
      JSON.stringify([
        Object.values(issues).map(({ id, version }) => [id, version]),
        Object.values(actions).map(({ id, version }) => [id, version]),
      ]),
    [issues, actions]
  );
  const [resultRevision, setResultRevision] = useState<string>();
  const [resultSearch, setResultSearch] = useState<string>();
  const search = JSON.stringify([query, page]);
  const [picked, setPicked] = useState<StartSelection>(),
    [context, setContext] = useState('');
  const currentAction = picked && actions[picked.action.id];
  const currentIssue = picked && issues[picked.issue.id];
  const searchCurrent = !loading && !error && resultRevision === indexRevision;
  const selectionCurrent = isSelectionCurrent(picked, currentAction, searchCurrent);
  useEffect(() => {
    if (!picked || picked.revision === indexRevision || !currentAction) return;
    setPicked((selection) =>
      selection !== picked
        ? selection
        : currentAction.version === picked.action.version
          ? { ...picked, issue: currentIssue ?? picked.issue, revision: indexRevision }
          : undefined
    );
  }, [picked, indexRevision, currentAction, currentIssue]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: A new index generation expires the current page token.
  useEffect(() => setPage(undefined), [indexRevision]);
  useEffect(() => {
    const controller = new AbortController();
    let current = true;
    setLoading(true);
    setError('');
    const timer = setTimeout(() => {
      void client
        .search(query, page, controller.signal)
        .then((data) => {
          if (current) {
            setResult(data);
            setResultRevision(indexRevision);
            setResultSearch(search);
            setPicked((selection) =>
              selection && selection.revision !== indexRevision
                ? refreshSearchSelection(selection, data.hits, indexRevision)
                : selection
            );
            setLoading(false);
          }
        })
        .catch((e) => {
          if (current) {
            setError(String(e));
            setResultSearch(undefined);
            setLoading(false);
          }
        });
    }, 150);
    return () => {
      current = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [client, query, page, search, indexRevision]);
  return (
    <Panel name="Start an issue" close={close} feedback={<CommandFeedback factory={factory} />}>
      <label>
        Search issues
        <input
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setPage(undefined);
            setPicked(undefined);
          }}
        />
      </label>
      <StartSearchResults
        result={result}
        loading={loading && resultSearch !== search}
        error={error}
        page={page}
        pickedIssueId={picked?.issue.id}
        refreshing={resultRevision !== indexRevision}
        onPick={(hit) =>
          setPicked({
            issue: hit.issue,
            action: hit.startAction,
            revision: resultRevision ?? indexRevision,
          })
        }
        onPageChange={setPage}
      />
      <label>
        Execution context
        <textarea
          value={context}
          onChange={(e) => setContext(e.target.value)}
          placeholder="Scope and instructions for this issue"
        />
      </label>
      {picked && (
        <>
          <p>
            Start #{picked.issue.number} · {title(picked.issue)}
          </p>
          <ActionButton
            action={picked.action}
            busy={factory.commandsBlocked || !selectionCurrent}
            label="Start selected issue"
            onClick={() =>
              void factory.submit(picked.action, { kind: 'start', payload: { context } })
            }
          />
        </>
      )}
    </Panel>
  );
}
