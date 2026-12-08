import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Checks } from '../src/canvas/presentation.js';
import { expect, it } from 'vitest';
import { fakeV2Server, type FactoryV2Snapshot, type WorkItem } from '../../src/http/index.js';
import { createCanvasProjection } from '../src/canvas/view-model.js';
import { canvasLayout, relationshipHighlights } from '../src/canvas/geometry.js';
import { scenarioBoard } from './fixtures/canvas/board.js';
function layout(board: FactoryV2Snapshot, collapsed: Set<string>) {
  return canvasLayout(createCanvasProjection()(board), {
    collapsed,
    titleMode: 'ellipsis',
    expandedNames: new Set(),
  });
}
import { routeCanvas } from '../src/canvas/routing.js';
import {
  computeItemDependencyLinks,
  createItemDependencyLinkInput,
} from '../src/canvas/item-dependency-links.js';
import { functionalDetailTests } from '../../test/helpers/tags.js';
const routeLayout = (graph: ReturnType<typeof canvasLayout>) =>
  computeItemDependencyLinks(createItemDependencyLinkInput(graph));
async function sample() {
  const app = fakeV2Server({ epoch: 'layout' });
  try {
    return (await app.inject('/api/v2/board')).json<FactoryV2Snapshot>();
  } finally {
    await app.close();
  }
}

const walkedEdges = ['4-0', '1-0', '3-0', '2-1', '6-4', '0-9'];
it.each([
  {
    mode: 'direct',
    prerequisites: [1, 3],
    dependants: [],
    related: [1, 3, 0],
    highlightedParents: [0, 1],
    activeEdges: ['4-0'],
  },
  {
    mode: 'transitive',
    prerequisites: [3, 2, 6],
    dependants: [],
    related: [3, 2, 6, 0],
    highlightedParents: [0],
    activeEdges: walkedEdges,
  },
  {
    mode: 'all',
    prerequisites: [1, 3, 2, 6],
    dependants: [9],
    related: [1, 3, 2, 6, 9, 0],
    highlightedParents: [0, 1, 9],
    activeEdges: walkedEdges,
  },
] as const)(
  'projects ordered parent highlights in $mode mode',
  functionalDetailTests,
  ({ mode, ...expected }) => {
    const highlights = relationshipHighlights(
      0,
      [
        { source: 4, target: 0 },
        { source: 6, target: 4 },
      ],
      { 0: 9, 1: 0, 2: 1, 3: 0, 8: 9 },
      [0, 1, 9],
      mode,
      'both',
      [4]
    );

    expect({
      prerequisites: [...highlights.prerequisites],
      dependants: [...highlights.dependants],
      related: [...highlights.related],
      highlightedParents: [...highlights.highlightedParents],
      activeEdges: [...highlights.activeEdges],
    }).toEqual(expected);
  }
);

it(
  'distinguishes unavailable priority and size ranks from known unmarked fields',
  functionalDetailTests,
  async () => {
    const seed = await sample();
    const template = seed.entities.issues['issue:1001'];
    if (template.metadata.state !== 'known' || template.project.state !== 'known')
      throw new Error('Expected known sample issue');
    const candidates: readonly {
      number: number;
      known: boolean;
      priority: number | 'unknown' | null;
      size: number | 'unknown' | null;
    }[] = [
      { number: 9000, known: false, priority: null, size: null },
      { number: 1, known: true, priority: 0, size: null },
      { number: 20, known: true, priority: 4, size: null },
      { number: 30, known: true, priority: 2, size: 0 },
      { number: 4, known: true, priority: 2, size: 4 },
      { number: 5, known: true, priority: 2, size: null },
      { number: 3, known: true, priority: null, size: 0 },
      { number: 50, known: false, priority: null, size: null },
      { number: 60, known: true, priority: 'unknown', size: null },
      { number: 7, known: true, priority: 0, size: 'unknown' },
      { number: 8, known: true, priority: 0, size: 0 },
      { number: 6, known: true, priority: 2, size: 'unknown' },
    ];
    for (const order of [candidates, [...candidates].reverse()]) {
      const issues: Record<keyof FactoryV2Snapshot['entities']['issues'], typeof template> = {};
      const items: Record<WorkItem['id'], WorkItem> = {};
      for (const candidate of order) {
        const id: keyof typeof issues = `issue:rank-${candidate.number}`;
        issues[id] = {
          ...template,
          id,
          number: candidate.number,
          metadata: {
            ...template.metadata,
            value: { ...template.metadata.value, title: `Issue ${candidate.number}`, labelIds: [] },
          },
          project: candidate.known
            ? {
                ...template.project,
                value: {
                  ...template.project.value,
                  priority:
                    candidate.priority === null
                      ? null
                      : candidate.priority === 'unknown'
                        ? { id: 'custom-priority', name: 'Custom priority', rank: null }
                        : {
                            id: `P${candidate.priority}`,
                            name: `P${candidate.priority}`,
                            rank: candidate.priority,
                          },
                  size:
                    candidate.size === null
                      ? null
                      : candidate.size === 'unknown'
                        ? { id: 'custom-size', name: 'Custom size', rank: null }
                        : {
                            id: candidate.size === 0 ? 'XS' : 'XL',
                            name: candidate.size === 0 ? 'XS' : 'XL',
                            rank: candidate.size,
                          },
                },
              }
            : {
                state: 'unknown',
                sourceId: template.project.sourceId,
                reason: 'Project unavailable',
              },
        };
        const itemId: WorkItem['id'] = `item:rank-${candidate.number}`;
        items[itemId] = {
          ...seed.entities.items['item:1001'],
          id: itemId,
          subject: { kind: 'issue', issueId: id },
          jobIds: [],
          threadIds: [],
          actionIds: [],
        };
      }
      const board: FactoryV2Snapshot = {
        ...seed,
        entities: {
          ...seed.entities,
          issues,
          items,
          relationships: {},
          stacks: {},
          jobs: {},
          maintenance: {},
          threads: {},
          actions: {},
        },
      };
      // Planned work flows from its bottom row toward the section header.
      expect(
        [...layout(board, new Set()).boxes]
          .sort((a, b) => b.y - a.y || a.x - b.x)
          .map((box) => box.item.issueNumbers[0].number)
      ).toEqual([50, 9000, 60, 7, 8, 1, 6, 30, 4, 5, 20, 3]);
    }
  }
);

it(
  'places each authoritative work item once and stacks tip above base',
  functionalDetailTests,
  async () => {
    const board = await sample(),
      graph = layout(board, new Set());
    expect(new Set(graph.boxes.map((c) => c.id)).size).toBe(
      Object.keys(board.entities.items).length
    );
    const stack = graph.panels.find((g) => g.stacked);
    if (!stack) throw new Error('Expected sample stack');
    expect(
      stack.rows.map(({ item: { item: i } }) =>
        i.subject.kind === 'pull-request' ? i.subject.pullRequestId : null
      )
    ).toEqual(['pr:2004', 'pr:2003']);
    const blocked = Object.values(board.entities.items).find(
      (i) => i.subject.kind === 'issue' && i.subject.issueId === 'issue:1007'
    );
    if (!blocked) throw new Error('Expected blocked candidate');
    expect(graph.connections).toContainEqual({
      source: graph.boxes.find((b) => b.item.item.id === 'item:1002')?.id,
      target: graph.boxes.find((b) => b.item.item.id === blocked.id)?.id,
    });
  }
);
it(
  'retains external dependency anchors when parent groups collapse',
  functionalDetailTests,
  async () => {
    const board = await sample();
    const initial = layout(board, new Set());
    const planned = initial.groups.find((g) => g.stage === 'planned');
    if (!planned) throw new Error('Expected Planned group');
    const graph = layout(board, new Set([planned.key]));
    expect(graph.boxes.some((c) => c.item.item.section === 'planned')).toBe(false);
    expect(graph.groups.find((g) => g.key === planned.key)?.collapsed).toBe(true);
    expect(graph.routingConnections.length).toBeGreaterThan(0);
    expect(graph.aggregateNodes.length).toBeGreaterThan(0);
  }
);
it(
  'routes a dependency from a hidden nested parent through collapsed group headings',
  functionalDetailTests,
  async () => {
    const seed = await sample();
    const scenario = scenarioBoard(seed, {
      items: [
        { id: 30, parent: 20, stage: 'planned', status: 'Planned', deps: [] },
        { id: 40, stage: 'planned', status: 'Planned', deps: [20] },
      ],
      metadata: Object.fromEntries(
        [10, 20, 30, 40].map((number) => [
          number,
          {
            number,
            title: `Issue ${number}`,
            url: `https://github.com/rafaeltab/wallpaperdb/issues/${number}`,
            labels: [],
            priority: null,
            size: null,
          },
        ])
      ),
      parentIds: [10, 20],
      parentOf: { 20: 10, 30: 20 },
      stackSpecs: [],
      synthetic: true,
    });
    const { factory } = scenario.meta;
    const model = createCanvasProjection()({
      ...scenario,
      meta: {
        ...scenario.meta,
        factory: {
          ...factory,
          concurrency: { ...factory.concurrency, occupied: 0 },
          admission: { ...factory.admission, consumed: 0 },
        },
      },
      entities: {
        ...scenario.entities,
        jobs: {},
        threads: {},
        maintenance: {},
        actions: Object.fromEntries(factory.actionIds.map((id) => [id, seed.entities.actions[id]])),
      },
    });
    const outer = model.parentIds.find((id) => model.metadata[id].number === 10);
    const nested = model.parentIds.find((id) => model.metadata[id].number === 20);
    const target = model.items.find((item) => item.item.id === 'item:visual-40');
    if (outer === undefined || nested === undefined || !target)
      throw new Error('Expected both parents and the dependant card');

    const outerKey = `planned-${outer}`;
    const unparentedKey = 'planned-none';
    const graph = canvasLayout(model, {
      collapsed: new Set([outerKey, unparentedKey]),
      titleMode: 'ellipsis',
      expandedNames: new Set(),
    });
    const headingAnchor = (key: string) => {
      const heading = graph.groups.find((group) => group.key === key);
      if (!heading?.collapsed) throw new Error(`Missing collapsed heading for ${key}`);
      const anchor = graph.aggregateNodes.find(
        (node) => node.x === heading.x && node.y === heading.y
      );
      if (!anchor) throw new Error(`Missing routing anchor for ${key}`);
      return anchor.id;
    };
    const sourceAnchor = headingAnchor(outerKey);
    const targetAnchor = headingAnchor(unparentedKey);
    expect(graph.routingConnections).toEqual([{ source: sourceAnchor, target: targetAnchor }]);
    expect(graph.routeRelationships.get(`${sourceAnchor}-${targetAnchor}`)).toEqual([
      { source: nested, target: target.id },
    ]);
  }
);
it(
  'routes around an intervening card and ends its arrow on the prerequisite',
  functionalDetailTests,
  () => {
    const graph = routeCanvas(
      [
        { id: 1, x: 50, y: 50, width: 100, height: 60 },
        { id: 2, x: 180, y: 50, width: 100, height: 160 },
        { id: 3, x: 320, y: 50, width: 100, height: 60 },
      ],
      [{ source: 3, target: 1 }],
      500,
      350
    );
    expect(graph[0].failed).toBe(false);
    expect(graph[0].points.at(-1)?.y).toBe(110);
    expect(graph[0].points.some((p) => p.y > 210 || p.y < 50)).toBe(true);
  }
);
it(
  'distinguishes current, previous, and head-only provider evidence',
  functionalDetailTests,
  async () => {
    const { comparisonLabel } = await import('../src/canvas/presentation.js');
    const board = await sample(),
      pr = board.entities.pullRequests['pr:2003'];
    if (pr.metadata.state !== 'known') throw new Error('Expected current PR metadata');
    const current = pr.metadata.value.comparison;
    expect(comparisonLabel(pr, current)).toBe('Current comparison');
    expect(comparisonLabel(pr, { ...current, headOid: 'previous-head' })).toBe(
      'Previous comparison'
    );
    expect(comparisonLabel(pr, { ...current, baseOid: null, baseRef: null })).toBe(
      'Head-only evidence; tested base unknown'
    );
  }
);
it(
  'packs sibling issues into two lanes inside their parent namespace',
  functionalDetailTests,
  async () => {
    const board = await sample(),
      graph = layout(board, new Set());
    const left = graph.boxes.find((c) => c.item.item.id === 'item:1001'),
      right = graph.boxes.find((c) => c.item.item.id === 'item:1007');
    if (!left || !right) throw new Error('Expected planned sibling issues');
    expect(left.x).not.toBe(right.x);
    expect(left.y).toBe(right.y);
    expect(Math.abs(left.x - right.x)).toBeGreaterThanOrEqual(left.width);
  }
);
it(
  'highlights verified PR-base relationships in the selected direction',
  functionalDetailTests,
  async () => {
    const model = createCanvasProjection()(await sample());
    const base = model.items.find((item) => item.item.id === 'item:1003');
    const tip = model.items.find((item) => item.item.id === 'item:1004');
    if (!base || !tip) throw new Error('Expected both PR cards');
    const highlights = (active: number, direction: 'prerequisites' | 'dependants') =>
      relationshipHighlights(
        active,
        model.selectionConnections ?? model.connections,
        model.parentOf,
        model.parentIds,
        'direct',
        direction,
        model.selectionContextIds
      );

    expect(highlights(tip.id, 'prerequisites').related).toEqual(new Set([base.id, tip.id]));
    expect(highlights(base.id, 'dependants').related).toEqual(new Set([base.id, tip.id]));
    expect(highlights(tip.id, 'dependants').related).toEqual(new Set([tip.id]));
  }
);

it(
  'keeps opaque work identities stable across snapshots and separate from displayed GitHub numbers',
  functionalDetailTests,
  async () => {
    const seed = await sample(),
      project = createCanvasProjection();
    const first = project(seed);
    const board = {
      ...seed,
      entities: {
        ...seed.entities,
        pullRequests: {
          ...seed.entities.pullRequests,
          'pr:2003': { ...seed.entities.pullRequests['pr:2003'], number: 1003 },
        },
      },
    };
    const next = project(board);
    expect(new Set(next.items.map((i) => i.id)).size).toBe(
      Object.keys(board.entities.items).length
    );
    for (const item of first.items)
      expect(next.items.find((i) => i.item.id === item.item.id)?.id).toBe(item.id);
    const pr = next.items.find((i) => i.item.id === 'item:1003');
    expect(pr?.pr).toBe(1003);
    expect(pr?.issueNumbers[0].number).toBe(1003);
  }
);
it(
  'does not let cyclic parent context hide authoritative work items',
  functionalDetailTests,
  async () => {
    const seed = await sample();
    const edge = Object.values(seed.entities.relationships).find((r) => r.kind === 'parent');
    if (edge?.kind !== 'parent') throw new Error('Expected parent relation');
    const board = {
      ...seed,
      entities: {
        ...seed.entities,
        relationships: {
          ...seed.entities.relationships,
          'relationship:cycle': {
            ...edge,
            id: 'relationship:cycle' as const,
            parentIssueId: edge.childIssueId,
            childIssueId: edge.parentIssueId,
          },
        },
      },
    };
    const graph = layout(board, new Set());
    expect(graph.boxes).toHaveLength(Object.keys(board.entities.items).length);
  }
);

it(
  'keeps an existing selection identity when it becomes a parent context',
  functionalDetailTests,
  async () => {
    const seed = await sample();
    const relation = Object.values(seed.entities.relationships).find(
      (edge) => edge.kind === 'parent'
    );
    const prerequisite = Object.values(seed.entities.relationships).find(
      (edge) => edge.kind === 'prerequisite'
    );
    if (!relation || !prerequisite) throw new Error('Expected parent and prerequisite relations');
    const hidden = 'issue:9998' as const;
    const board = {
      ...seed,
      entities: {
        ...seed.entities,
        relationships: {
          [relation.id]: { ...relation, childIssueId: hidden },
          [prerequisite.id]: {
            ...prerequisite,
            prerequisiteIssueId: hidden,
            dependantIssueId: 'issue:1001' as const,
          },
        },
      },
    };
    const project = createCanvasProjection();
    const first = project(board);
    const youngerChild = {
      ...relation,
      id: 'relationship:new-child' as const,
      childIssueId: 'issue:9999' as const,
      parentIssueId: hidden,
    };
    const next = project({
      ...board,
      entities: {
        ...board.entities,
        relationships: { ...board.entities.relationships, [youngerChild.id]: youngerChild },
      },
    });
    expect(next.parentIds).toHaveLength(2);
    expect(first.selectionContextIds).toHaveLength(1);
    expect(next.parentIds[0]).toBe(first.parentIds[0]);
    expect(next.parentOf[next.parentIds[1]]).toBe(first.parentIds[0]);
    expect(next.parentIds[1]).toBe(first.selectionContextIds?.[0]);
    expect(next.items.map(({ id }) => id)).toEqual(first.items.map(({ id }) => id));
  }
);

it(
  'uses PR ancestry for selection while stack ordering supplies its visual connection',
  functionalDetailTests,
  async () => {
    const data = createCanvasProjection()(await sample());
    const base = data.items.find((i) => i.item.id === 'item:1003'),
      tip = data.items.find((i) => i.item.id === 'item:1004');
    if (!base || !tip) throw new Error('Expected stacked items');
    expect(data.selectionConnections).toContainEqual({ source: base.id, target: tip.id });
    expect(data.connections).not.toContainEqual({ source: base.id, target: tip.id });
  }
);

it.each(['separate-stacks', 'independent'])(
  'renders verified PR ancestry between %s cards',
  functionalDetailTests,
  async (placement) => {
    const seed = await sample(),
      stack = Object.values(seed.entities.stacks)[0];
    if (!stack) throw new Error('Expected sample stack');
    const board: FactoryV2Snapshot = {
      ...seed,
      entities: {
        ...seed.entities,
        stacks:
          placement === 'independent'
            ? {}
            : {
                'stack:base': { ...stack, id: 'stack:base', pullRequestIdsBaseToTip: ['pr:2003'] },
                'stack:tip': { ...stack, id: 'stack:tip', pullRequestIdsBaseToTip: ['pr:2004'] },
              },
      },
    };
    const graph = layout(board, new Set()),
      base = graph.boxes.find((box) => box.item.item.id === 'item:1003'),
      tip = graph.boxes.find((box) => box.item.item.id === 'item:1004');
    if (!base || !tip) throw new Error('Expected visible PR cards');
    expect(graph.connections).toContainEqual({ source: base.id, target: tip.id });
    expect(graph.routingConnections).toContainEqual({ source: base.id, target: tip.id });
  }
);

it.each([
  {
    name: 'fork',
    numbers: [10, 11, 12],
    edges: [
      [10, 11],
      [10, 12],
    ],
    prefix: [],
    routes: 2,
  },
  {
    name: 'mixed fork',
    numbers: [10, 11, 12, 13],
    edges: [
      [10, 11],
      [11, 12],
      [11, 13],
    ],
    prefix: [10, 11],
    routes: 2,
  },
  { name: 'unconnected PRs', numbers: [10, 11, 12], edges: [], prefix: [], routes: 0, gap: 12 },
  {
    name: 'linear stack',
    numbers: [10, 11, 12],
    edges: [
      [10, 11],
      [11, 12],
    ],
    prefix: [10, 11, 12],
    routes: 0,
    gap: 0,
  },
])('routes $name ancestry around the PR cards', functionalDetailTests, async (scenario) => {
  const seed = await sample();
  const base = scenarioBoard(seed, {
    items: scenario.numbers.map((n) => ({
      id: n,
      pr: n,
      stage: 'review',
      status: 'Needs review',
      deps: [],
    })),
    metadata: Object.fromEntries(
      scenario.numbers.map((n) => [
        n,
        {
          number: n,
          title: `PR ${n}`,
          url: '',
          labels: [],
          priority: null,
          size: null,
        },
      ])
    ),
    parentIds: [],
    parentOf: {},
    synthetic: true,
    stackSpecs: scenario.prefix.length
      ? [{ key: 'prefix', ids: scenario.prefix, stacked: true }]
      : [],
  });
  type Relationship =
    FactoryV2Snapshot['entities']['relationships'][keyof FactoryV2Snapshot['entities']['relationships']];
  const relationships: Record<Relationship['id'], Relationship> = {};
  for (const [from, to] of scenario.edges) {
    const id: Relationship['id'] = `relationship:fork-${from}-${to}`;
    relationships[id] = {
      id,
      version: '1',
      kind: 'pr-base',
      basePullRequestId: `pr:visual-${from}`,
      tipPullRequestId: `pr:visual-${to}`,
      evidence: {
        state: 'known',
        value: 'git-ancestry',
        sourceId: 'source:github',
        observedAt: seed.committedAt,
      },
    };
  }
  const board: FactoryV2Snapshot = { ...base, entities: { ...base.entities, relationships } },
    graph = layout(board, new Set());
  const routes = routeLayout(graph);
  expect(routes).toHaveLength(scenario.routes);
  expect(routes.every((route) => !route.failed)).toBe(true);
  if (scenario.gap !== undefined)
    for (const panel of graph.panels)
      for (let i = 1; i < panel.rows.length; i++)
        expect(panel.rows[i].y - panel.rows[i - 1].y - panel.rows[i - 1].height).toBe(scenario.gap);
});

it.each(['expanded', 'target collapsed', 'all collapsed'])(
  'routes ancestry above the next packed panel with %s',
  functionalDetailTests,
  async (visibility) => {
    const seed = await sample(),
      stackIds = [
        [10, 11],
        [12, 13],
        [14, 15],
        [16, 17],
        [18, 19],
      ],
      numbers = [...stackIds.flat(), ...Array.from({ length: 90 }, (_, i) => 1000 + i)];
    const base = scenarioBoard(seed, {
      items: numbers.map((n) => ({
        id: n,
        ...(n < 1000 ? { pr: n } : {}),
        stage: n < 1000 ? 'review' : 'planned',
        status: 'Needs review',
        deps: [],
      })),
      metadata: Object.fromEntries(
        numbers.map((n) => [
          n,
          { number: n, title: `PR ${n}`, url: '', labels: [], priority: null, size: null },
        ])
      ),
      parentIds: [],
      parentOf: {},
      synthetic: true,
      stackSpecs: stackIds.map((ids, i) => ({ key: `s${i}`, ids, stacked: true })),
    });
    type Relationship =
      FactoryV2Snapshot['entities']['relationships'][keyof FactoryV2Snapshot['entities']['relationships']];
    const relationships: Record<Relationship['id'], Relationship> = {};
    for (const [from, to] of [...stackIds, [11, 12], [11, 14]]) {
      const id: Relationship['id'] = `relationship:packed-${from}-${to}`;
      relationships[id] = {
        id,
        version: '1',
        kind: 'pr-base',
        basePullRequestId: `pr:visual-${from}`,
        tipPullRequestId: `pr:visual-${to}`,
        evidence: {
          state: 'known',
          value: 'git-ancestry',
          sourceId: 'source:github',
          observedAt: seed.committedAt,
        },
      };
    }
    const board: FactoryV2Snapshot = { ...base, entities: { ...base.entities, relationships } },
      graph = layout(
        board,
        new Set(
          visibility === 'all collapsed'
            ? stackIds.map((_, i) => `stack:stack:s${i}`)
            : visibility === 'target collapsed'
              ? ['stack:stack:s1']
              : []
        )
      ),
      target = graph.panels.find((p) => p.key === 'stack:s1'),
      next = graph.panels.find((p) => p.key === 'stack:s4');
    if (!target || !next) throw new Error('Expected packed target and following panel');
    expect(next.x).toBe(target.x);
    expect(next.y - target.y - target.height).toBe(52);
    expect(target.rows.map((row) => row.item.pr)).toEqual(
      visibility === 'expanded' ? [13, 12] : []
    );
    const routes = routeLayout(graph);
    expect(routes).toHaveLength(2);
    expect(routes.every((route) => !route.failed)).toBe(true);
  }
);

it(
  'displays a cyclic prerequisite component beside another dependency chain',
  functionalDetailTests,
  async () => {
    const seed = await sample(),
      edge = Object.values(seed.entities.relationships).find((r) => r.kind === 'prerequisite');
    if (edge?.kind !== 'prerequisite') throw new Error('Expected prerequisite fixture');
    const items = { ...seed.entities.items };
    for (const item of Object.values(items)) {
      if (['item:1001', 'item:1002', 'item:1005', 'item:1007'].includes(item.id))
        items[item.id] = {
          ...item,
          section: 'planned',
          jobIds: [],
          threadIds: [],
          actionIds: [],
          status: { code: 'ready', label: 'Ready', active: false, since: null },
        };
      else delete items[item.id];
    }
    const board: FactoryV2Snapshot = {
      ...seed,
      entities: {
        ...seed.entities,
        items,
        relationships: {
          'relationship:cycle-a': {
            ...edge,
            id: 'relationship:cycle-a',
            prerequisiteIssueId: 'issue:1001',
            dependantIssueId: 'issue:1002',
          },
          'relationship:cycle-b': {
            ...edge,
            id: 'relationship:cycle-b',
            prerequisiteIssueId: 'issue:1002',
            dependantIssueId: 'issue:1001',
          },
          'relationship:chain': {
            ...edge,
            id: 'relationship:chain',
            prerequisiteIssueId: 'issue:1005',
            dependantIssueId: 'issue:1007',
          },
        },
      },
    };
    const graph = layout(board, new Set());
    expect(
      graph.boxes.map(({ item, x, y, width, height }) => ({
        id: item.item.id,
        x,
        y,
        width,
        height,
      }))
    ).toEqual([
      { id: 'item:1002', x: 44, y: 250, width: 384, height: 82 },
      { id: 'item:1001', x: 44, y: 108, width: 384, height: 82 },
      { id: 'item:1005', x: 468, y: 250, width: 384, height: 82 },
      { id: 'item:1007', x: 468, y: 108, width: 384, height: 82 },
    ]);
  }
);

it.each([
  { baseOid: null, baseRef: null },
  { baseOid: 'different-base', baseRef: 'different-target' },
])(
  'preserves same-head CI with tested base $baseOid / $baseRef',
  functionalDetailTests,
  async (base) => {
    const board = await sample(),
      pr = board.entities.pullRequests['pr:2003'];
    if (pr.metadata.state !== 'known' || pr.checks.state !== 'known')
      throw new Error('Expected current PR and checks');
    const checks: typeof pr.checks = {
      ...pr.checks,
      value: {
        ...pr.checks.value,
        state: 'passed',
        comparison: { headOid: pr.metadata.value.comparison.headOid, ...base },
        groups: [{ ...pr.checks.value.groups[0], state: 'passed' }],
      },
    };
    for (const target of ['original-target', 'advanced-target']) {
      const current = {
        ...pr,
        checks,
        metadata: {
          ...pr.metadata,
          value: {
            ...pr.metadata.value,
            comparison: { ...pr.metadata.value.comparison, baseOid: target, baseRef: target },
          },
        },
      };
      const markup = renderToStaticMarkup(createElement(Checks, { pr: current }));
      expect(markup).toContain('Checks: passed. Current head');
      expect(markup).toContain('fc-check-passed');
    }
  }
);

it.each(['previous', 'missing-head', 'missing-metadata', 'missing-checks', 'unknown'])(
  'does not present %s observations as current-head success',
  functionalDetailTests,
  async (scenario) => {
    const board = await sample(),
      pr = board.entities.pullRequests['pr:2003'];
    if (pr.metadata.state !== 'known' || pr.checks.state !== 'known')
      throw new Error('Expected current PR and checks');
    const observed: typeof pr = {
      ...pr,
      metadata:
        scenario === 'missing-metadata'
          ? { state: 'unknown', sourceId: pr.metadata.sourceId, reason: 'Unavailable' }
          : pr.metadata,
      checks:
        scenario === 'missing-checks'
          ? { state: 'unknown', sourceId: pr.checks.sourceId, reason: 'Unavailable' }
          : {
              ...pr.checks,
              value: {
                ...pr.checks.value,
                state: scenario === 'unknown' ? 'unknown' : 'passed',
                comparison: {
                  ...pr.metadata.value.comparison,
                  headOid:
                    scenario === 'missing-head'
                      ? ''
                      : scenario === 'previous'
                        ? 'old-head'
                        : pr.metadata.value.comparison.headOid,
                },
                groups: [
                  {
                    ...pr.checks.value.groups[0],
                    state: scenario === 'unknown' ? 'unknown' : 'passed',
                  },
                ],
              },
            },
    };
    const markup = renderToStaticMarkup(createElement(Checks, { pr: observed }));
    expect(markup).not.toContain('fc-check-passed');
    expect(markup).not.toContain('Checks: passed. Current head"');
    if (scenario === 'previous') expect(markup).toContain('Previous head');
    if (scenario === 'missing-checks') expect(markup).toContain('Checks unknown');
  }
);
