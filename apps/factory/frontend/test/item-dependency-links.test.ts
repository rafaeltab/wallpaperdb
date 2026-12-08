import { expect, it } from 'vitest';
import {
  computeItemDependencyLinks,
  createItemDependencyLinkRouter,
  type ItemDependencyLinkInput,
} from '../src/canvas/item-dependency-links.js';
import { itemDependencyLinkGoldens as goldens } from './fixtures/canvas/item-dependency-link-goldens.js';
import { projectCanvasLinkScenarios } from './fixtures/canvas/project-canvas-links.js';
import { functionalDetailTests } from '../../test/helpers/tags.js';

it(
  'preserves a missing Project item dependency endpoint without inventing a link',
  functionalDetailTests,
  () => {
    expect(
      computeItemDependencyLinks({
        nodes: [],
        edges: [{ source: 1, target: 2 }],
        width: 100,
        height: 100,
      })
    ).toEqual([]);
  }
);

it(
  'retains the port slots and order of dependencies with a missing endpoint',
  functionalDetailTests,
  () => {
    const links = computeItemDependencyLinks({
      nodes: [
        { id: 1, x: 400, y: 60, width: 120, height: 90 },
        { id: 2, x: 60, y: 60, width: 120, height: 90, bottomPort: { x: 90, width: 60 } },
      ],
      edges: [
        { source: 99, target: 2 },
        { source: 1, target: 2 },
        { source: 1, target: 98 },
      ],
      width: 800,
      height: 400,
    });

    expect(links).toMatchObject([{ source: 1, target: 2, label: 'B', failed: false }]);
    expect(links[0].points[0]).toEqual({ x: 400, y: 90 });
    expect(links[0].points.at(-1)).toEqual({ x: 130, y: 150 });
  }
);

it(
  'marks the fallback link as failed when neither endpoint has a usable position',
  functionalDetailTests,
  () => {
    expect(
      computeItemDependencyLinks({
        nodes: [
          { id: 1, x: 0, y: 0, width: NaN, height: 0 },
          { id: 2, x: 50, y: 100, width: 10, height: NaN, bottomPort: { x: NaN, width: 10 } },
        ],
        edges: [{ source: 1, target: 2 }],
        width: 800,
        height: 400,
      })
    ).toMatchObject([{ source: 1, target: 2, failed: true }]);
  }
);

it('fails only the links whose endpoint has an unusable position', functionalDetailTests, () => {
  const links = computeItemDependencyLinks({
    nodes: [
      { id: 1, x: 0, y: 100, width: 100, height: 40 },
      { id: 2, x: NaN, y: 300, width: 100, height: 40 },
      { id: 3, x: NaN, y: 100, width: 100, height: 40 },
      { id: 4, x: 400, y: 300, width: 100, height: 40 },
      { id: 5, x: 600, y: 60, width: 100, height: 40 },
    ],
    edges: [
      { source: 1, target: 2 },
      { source: 3, target: 4 },
      { source: 1, target: 5 },
    ],
    width: 1000,
    height: 800,
  });

  expect(links).toMatchObject([
    { source: 1, target: 2, failed: true },
    { source: 3, target: 4, failed: true },
    { source: 1, target: 5, failed: false },
  ]);
  expect(links[2].d).not.toContain('NaN');
});

it.each(goldens)(
  'preserves exact Project canvas dependency-link geometry for $name',
  { ...functionalDetailTests, timeout: 30000 },
  ({ input, links }) => {
    expect(computeItemDependencyLinks(input)).toEqual(links);
  }
);

it(
  'assembles the same compact geometry for production, tests and the worker',
  functionalDetailTests,
  () => {
    expect(JSON.parse(JSON.stringify(projectCanvasLinkScenarios()))).toEqual(
      goldens.map(({ name, input }) => ({ name, input }))
    );
  }
);

it(
  'leaves Project canvas input geometry unchanged while computing links',
  functionalDetailTests,
  () => {
    const fixture = goldens.find((golden) => golden.name === 'varied-ellipsis');
    if (!fixture) throw new Error('Missing varied Project canvas fixture');
    const input = structuredClone(fixture.input);
    for (const node of input.nodes) {
      if (node.bottomPort) Object.freeze(node.bottomPort);
      Object.freeze(node);
    }
    for (const edge of input.edges) Object.freeze(edge);
    Object.freeze(input.nodes);
    Object.freeze(input.edges);
    Object.freeze(input);
    expect(computeItemDependencyLinks(input)).toEqual(fixture.links);
    expect(input).toEqual(fixture.input);
  }
);

const separated: ItemDependencyLinkInput = {
  nodes: [
    { id: 1, x: 400, y: 60, width: 100, height: 60 },
    { id: 2, x: 60, y: 60, width: 100, height: 60 },
    { id: 3, x: 400, y: 1400, width: 100, height: 60 },
    { id: 4, x: 60, y: 1400, width: 100, height: 60 },
    { id: 5, x: 1000, y: 1400, width: 100, height: 60 },
  ],
  edges: [
    { source: 1, target: 2 },
    { source: 3, target: 4 },
  ],
  width: 1800,
  height: 2000,
};

it(
  'publishes each finished dependency link in the existing routing order',
  functionalDetailTests,
  () => {
    const route = createItemDependencyLinkRouter();
    const progress = route(separated);
    const first = progress.next();
    expect(first.done).toBe(false);
    expect(first.value).toMatchObject({ source: 1, target: 2 });
    const second = progress.next();
    expect(second.done).toBe(false);
    expect(second.value).toMatchObject({ source: 3, target: 4 });
    expect(progress.next().done).toBe(true);
    expect([first.value, second.value]).toEqual(computeItemDependencyLinks(separated));
  }
);

it(
  'retains an unaffected link across distant geometry changes without rerouting it',
  functionalDetailTests,
  () => {
    const route = createItemDependencyLinkRouter();
    const before = [...route(separated)];
    const changed = {
      ...separated,
      nodes: separated.nodes.map((node) => (node.id === 5 ? { ...node, x: 1200 } : node)),
    };
    const after = [...route(changed)];
    expect(after[0]).toBe(before[0]);
    expect(after).toEqual(computeItemDependencyLinks(changed));
  }
);

it(
  'does not reuse a link when nearby geometry can change its search axes',
  functionalDetailTests,
  () => {
    const route = createItemDependencyLinkRouter();
    const before = [...route(separated)];
    const changed = {
      ...separated,
      nodes: [...separated.nodes, { id: 6, x: 240, y: 40, width: 60, height: 100 }],
    };
    const after = [...route(changed)];
    expect(after[0]).not.toBe(before[0]);
    expect(after).toEqual(computeItemDependencyLinks(changed));
  }
);

it(
  'invalidates ordered labels and colors when dependency order changes',
  functionalDetailTests,
  () => {
    const route = createItemDependencyLinkRouter();
    const before = [...route(separated)];
    const changed = { ...separated, edges: [...separated.edges].reverse() };
    const after = [...route(changed)];
    expect(after[0]).not.toBe(before[1]);
    expect(after[1]).not.toBe(before[0]);
    expect(after).toEqual(computeItemDependencyLinks(changed));
  }
);

it(
  'retains a later unaffected route even when an earlier distant route changes',
  functionalDetailTests,
  () => {
    const route = createItemDependencyLinkRouter();
    const before = [...route(separated)];
    const changed = {
      ...separated,
      nodes: separated.nodes.map((node) => (node.id === 1 ? { ...node, x: 420 } : node)),
    };
    const after = [...route(changed)];
    expect(after[0]).not.toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect(after).toEqual(computeItemDependencyLinks(changed));
  }
);

it(
  'invalidates a later route when an earlier nearby path changes its occupied lanes',
  functionalDetailTests,
  () => {
    const route = createItemDependencyLinkRouter();
    const input = {
      ...separated,
      nodes: separated.nodes.map((node) =>
        node.id === 3 || node.id === 4 ? { ...node, y: 200 } : node
      ),
    };
    const before = [...route(input)];
    const changed = {
      ...input,
      nodes: input.nodes.map((node) => (node.id === 1 ? { ...node, x: 180 } : node)),
    };
    const after = [...route(changed)];
    expect(after[0].points).not.toEqual(before[0].points);
    expect(after[1]).not.toBe(before[1]);
    expect(after).toEqual(computeItemDependencyLinks(changed));
  }
);

it(
  'invalidates a shared source fan when a future dependency changes its terminal',
  functionalDetailTests,
  () => {
    const route = createItemDependencyLinkRouter();
    const before = [...route(separated)];
    const changed = { ...separated, edges: [...separated.edges, { source: 1, target: 4 }] };
    const after = [...route(changed)];
    expect(after[0]).not.toBe(before[0]);
    expect(after[0].points[0]).not.toEqual(before[0].points[0]);
    expect(after).toEqual(computeItemDependencyLinks(changed));
  }
);

it('validates failed search windows before reusing a fallback link', functionalDetailTests, () => {
  const route = createItemDependencyLinkRouter();
  const input: ItemDependencyLinkInput = {
    ...separated,
    edges: separated.edges.slice(0, 1),
    nodes: [...separated.nodes, { id: 6, x: 0, y: 0, width: 1000, height: 1000 }],
  };
  const before = [...route(input)];
  expect(before[0].failed).toBe(true);
  const changed = {
    ...input,
    nodes: [...input.nodes, { id: 7, x: 900, y: 20, width: 10, height: 10 }],
  };
  const after = [...route(changed)];
  expect(after[0]).not.toBe(before[0]);
  expect(after).toEqual(computeItemDependencyLinks(changed));
});
