import assert from 'node:assert/strict';
import { Effect } from 'effect';
import { setup } from './test/helpers/catalogue.js';

async function search(targets) {
  const { catalogue, read } = await setup();
  const result = await Effect.runPromise(catalogue.search({ color: { targets } }));
  if (result._tag === 'InvalidSearch') {
    assert.equal(read.selections.length, 0);
    return null;
  }
  assert.equal(result._tag, 'Found');
  return read.selections[0].color;
}

function equivalentColors(short, long) {
  return async () => {
    const expected = await search([{ color: long }]);
    assert.ok(expected);
    assert.deepEqual(await search([{ color: short }]), expected);
  };
}

function rejectedColors(colors) {
  return async () => {
    for (const color of colors) {
      assert.equal(await search([{ color }]), null);
    }
  };
}

const probes = [
  equivalentColors('#f00', '#ff0000'),
  equivalentColors('#AbC', '#aabbcc'),
  equivalentColors('#000', '#000000'),
  async () => assert.deepEqual(await search([{ color: '#f00' }, { color: '#ff0000' }]), {
    targetCount: 2,
    utilities: [{ key: 'r0004_v_q050_w1', multiplicity: 2 }],
  }),
  async () => assert.deepEqual(
    await search([{ color: '#f00', mode: 'proportions', percent: 20, quality: 'strict' }]),
    { targetCount: 1, utilities: [{ key: 'r0004_p020_q100_w3', multiplicity: 1 }] }
  ),
  rejectedColors(['#ffff', '#ffffffff']),
  rejectedColors([' #fff', '#fff ', '#fgg', 'fff', '#fff\n']),
  async () => assert.deepEqual(await search([{ color: '#ff0000' }, { name: 'dark' }]), {
    targetCount: 2,
    utilities: [
      { key: 'r0004_v_q050_w1', multiplicity: 1 },
      { key: 'n_dark_v_q050_w1', multiplicity: 1 },
    ],
  }),
];

const scores = [];
for (const probe of probes) {
  try {
    await probe();
    scores.push(1);
  } catch (error) {
    console.error(error);
    scores.push(0);
  }
}
console.log(JSON.stringify(scores));
process.exitCode = scores.includes(0) ? 1 : 0;
