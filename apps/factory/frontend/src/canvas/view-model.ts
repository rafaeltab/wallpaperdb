import type { WorkItem } from '../../../src/http/index.js';
import {
  issueIds,
  metadataIssue,
  subject,
  title,
  type Board,
  type Issue,
  type PullRequest,
} from './model.js';
import type { Edge } from './routing.js';
import type { Stage } from './geometry-types.js';

export interface CanvasMetadata {
  number: number | null;
  title: string;
  url?: string;
  labels: { name: string; color: string }[];
  labelsKnown: boolean;
  priority: string | null;
  size: string | null;
  priorityRank?: number;
  sizeRank?: number;
  projectKnown: boolean;
}
export interface CanvasItem {
  /** Stable local geometry identity, independent of issue and PR numbers. */
  id: number;
  item: WorkItem;
  parent?: number;
  stage: Stage;
  status: string;
  active: boolean;
  pr?: number;
  prState?: 'open' | 'closed' | 'merged';
  draft?: boolean;
  prUrl?: string;
  issueNumbers: { number: number; url?: string }[];
  thread?: boolean;
}
export interface CanvasData {
  items: CanvasItem[];
  metadata: Record<number, CanvasMetadata>;
  parentIds: number[];
  parentOf: Record<number, number>;
  stackSpecs: { key: string; ids: number[]; stacked: boolean }[];
  connections: Edge[];
  selectionConnections?: Edge[];
  selectionContextIds?: number[];
}

/** Maps opaque contract identities to stable canvas IDs without interpreting their contents. */
export function createCanvasProjection() {
  const identities = new Map<string, number>();
  function identity(key: string) {
    let id = identities.get(key);
    if (id === undefined) {
      id = identities.size + 1;
      identities.set(key, id);
    }
    return id;
  }
  return (board: Board): CanvasData => {
    const metadata: CanvasData['metadata'] = {};
    const meta = (entity: ReturnType<typeof subject>, issue?: Issue): CanvasMetadata => {
      const fields = issue?.project.state === 'known' ? issue.project.value : undefined;
      const labels = issue?.metadata ?? entity?.metadata;
      return {
        number: entity?.number ?? null,
        title: title(entity),
        url: entity?.metadata.state === 'known' ? entity.metadata.value.url : undefined,
        labelsKnown: labels?.state === 'known',
        labels:
          labels?.state === 'known'
            ? labels.value.labelIds.flatMap((id) => {
                const label = board.entities.labels[id];
                return label
                  ? [
                      {
                        name: label.name,
                        color: /^[0-9a-f]{6}$/i.test(label.color) ? label.color : '888888',
                      },
                    ]
                  : [];
              })
            : [],
        priority: fields?.priority?.name ?? null,
        size: fields?.size?.name ?? null,
        priorityRank: fields?.priority?.rank ?? undefined,
        sizeRank: fields?.size?.rank ?? undefined,
        projectKnown: fields !== undefined,
      };
    };
    const { parentIssues, parentIds, parentOf } = projectParentContexts(
      board,
      identity,
      meta,
      metadata
    );
    const { items, issueNodes, prNodes } = projectWorkCards(
      board,
      parentIssues,
      identity,
      meta,
      metadata
    );
    const stackConnections: Edge[] = [];
    const connections: Edge[] = [],
      keys = new Set<string>();
    function connect(source: number, target: number) {
      const key = `${source}-${target}`;
      if (source !== target && !keys.has(key)) {
        keys.add(key);
        connections.push({ source, target });
      }
    }
    const nodes = (key: string) => [
      ...new Set([
        ...(issueNodes.get(key) ?? []),
        ...(parentIds.includes(identity(key)) ? [identity(key)] : []),
      ]),
    ];
    const contextConnections: Edge[] = [],
      selectionContextIds = new Set<number>();
    function selectionNodes(key: string, visible: number[]) {
      if (visible.length) return visible;
      const id = identity(key);
      selectionContextIds.add(id);
      return [id];
    }
    for (const edge of Object.values(board.entities.relationships)) {
      if (edge.kind === 'prerequisite') {
        const sources = nodes(edge.prerequisiteIssueId),
          targets = nodes(edge.dependantIssueId);
        for (const source of sources) for (const target of targets) connect(source, target);
        if (!sources.length || !targets.length)
          for (const source of selectionNodes(edge.prerequisiteIssueId, sources))
            for (const target of selectionNodes(edge.dependantIssueId, targets))
              contextConnections.push({ source, target });
      }
      if (edge.kind === 'pr-base')
        for (const source of prNodes.get(edge.basePullRequestId) ?? [])
          for (const target of prNodes.get(edge.tipPullRequestId) ?? [])
            stackConnections.push({ source, target });
    }
    const used = new Set<number>();
    const stackSpecs: CanvasData['stackSpecs'] = Object.values(board.entities.stacks).flatMap(
      (stack) => {
        const ids = stack.pullRequestIdsBaseToTip
          .flatMap((pr) => prNodes.get(pr) ?? [])
          .filter((id) => items.some((i) => i.id === id && i.stage === 'review') && !used.has(id));
        ids.forEach((id) => {
          used.add(id);
        });
        return ids.length ? [{ key: stack.id, ids, stacked: true }] : [];
      }
    );
    const independent = items.filter((i) => i.stage === 'review' && !used.has(i.id));
    if (independent.length)
      stackSpecs.push({ key: 'independent', ids: independent.map((i) => i.id), stacked: false });
    for (const edge of stackConnections)
      if (
        !stackSpecs.some(
          (stack) =>
            stack.stacked && stack.ids.includes(edge.source) && stack.ids.includes(edge.target)
        )
      )
        connect(edge.source, edge.target);
    return {
      items,
      metadata,
      parentIds,
      parentOf,
      stackSpecs,
      connections,
      selectionConnections: [
        ...connections,
        ...contextConnections,
        ...stackConnections.filter((edge) => !keys.has(`${edge.source}-${edge.target}`)),
      ],
      selectionContextIds: [...selectionContextIds],
    };
  };
}

function projectWorkCards(
  board: Board,
  parentIssues: ReadonlyMap<string, string>,
  identity: (key: string) => number,
  meta: (entity: ReturnType<typeof subject>, issue?: Issue) => CanvasMetadata,
  metadata: CanvasData['metadata']
) {
  const items: CanvasItem[] = [];
  const issueNodes = new Map<string, number[]>();
  const prNodes = new Map<string, number[]>();
  for (const item of Object.values(board.entities.items)) {
    const entity = subject(board, item);
    const issue = metadataIssue(board, item);
    const id = identity(item.id);
    const pr =
      item.subject.kind === 'pull-request'
        ? board.entities.pullRequests[item.subject.pullRequestId]
        : undefined;
    metadata[id] = meta(entity, issue);
    const parent = issue && parentIssues.get(issue.id);
    const associated = issueIds(item);
    items.push(workCard(board, item, id, parent ? identity(parent) : undefined, pr, associated));
    for (const key of associated) addNode(issueNodes, key, id);
    if (item.subject.kind === 'pull-request') addNode(prNodes, item.subject.pullRequestId, id);
  }
  return { items, issueNodes, prNodes };
}

function addNode(map: Map<string, number[]>, key: string, value: number) {
  map.set(key, [...(map.get(key) ?? []), value]);
}

function workCard(
  board: Board,
  item: WorkItem,
  id: number,
  parent: number | undefined,
  pr: PullRequest | undefined,
  associated: readonly string[]
): CanvasItem {
  const prMetadata = pr?.metadata.state === 'known' ? pr.metadata.value : undefined;
  return {
    id,
    item,
    parent,
    stage: item.section === 'in-review' ? 'review' : item.section,
    status: item.status.label,
    active: item.status.active,
    pr: pr?.number,
    prState: prMetadata?.state,
    prUrl: prMetadata?.url,
    draft: prMetadata?.draft,
    issueNumbers: associated.flatMap((key) => {
      const issue = board.entities.issues[key as keyof Board['entities']['issues']];
      return issue
        ? [
            {
              number: issue.number,
              url: issue.metadata.state === 'known' ? issue.metadata.value.url : undefined,
            },
          ]
        : [];
    }),
    thread: item.threadIds.length > 0,
  };
}

function projectParentContexts(
  board: Board,
  identity: (key: string) => number,
  meta: (entity: ReturnType<typeof subject>, issue?: Issue) => CanvasMetadata,
  metadata: CanvasData['metadata']
) {
  const parentIssues = new Map<string, string>();
  for (const relation of Object.values(board.entities.relationships))
    if (relation.kind === 'parent' && !parentIssues.has(relation.childIssueId))
      parentIssues.set(relation.childIssueId, relation.parentIssueId);

  const parentIds = [...new Set(parentIssues.values())].map((key) => {
    const id = identity(key);
    const issue = board.entities.issues[key as keyof Board['entities']['issues']];
    metadata[id] = meta(issue, issue);
    return id;
  });

  // Parent context is a namespace even when the same issue also has a work card.
  const parentOf: CanvasData['parentOf'] = {};
  for (const [child, parent] of parentIssues) {
    // A child without a visible heading still reserves its stable identity.
    const childId = identity(child);
    if (parentIds.includes(childId) && !parentChainCycles(child, parent, parentIssues))
      parentOf[childId] = identity(parent);
  }
  return { parentIssues, parentIds, parentOf };
}

function parentChainCycles(
  child: string,
  parent: string,
  parentIssues: ReadonlyMap<string, string>
) {
  if (child === parent) return true;
  const seen = new Set([child]);
  let ancestor: string | undefined = parent;
  while (ancestor) {
    if (seen.has(ancestor)) return true;
    seen.add(ancestor);
    ancestor = parentIssues.get(ancestor);
  }
  return false;
}
