import assert from 'node:assert/strict';
import { mock } from 'node:test';

const address = '192.0.2.44';
const calls = [];
let fault;

mock.module('node:dns/promises', {
  namedExports: {
    async lookup(name, options) {
      calls.push([name, options]);
      if (fault) throw fault;
      return { address, family: 4 };
    },
  },
});

const cases = [
  { input: 'localhoſt.', invalid: true },
  { input: 'a\n.example.', invalid: true },
  { input: 'a\u2028.example.', invalid: true },
  { input: '短名.δοκιμή.', host: '短名.δοκιμή.' },
  { input: 'a.１２３.', host: 'a.１２３.' },
  { input: 'host_1.example.', invalid: true },
  { input: '\uFEFF007\uFEFF', host: '007' },
  { input: '中文', host: '中文' },
  { input: '.a.', invalid: true },
  { input: '𐐀'.repeat(32) + '.x.', invalid: true },
  { input: '𐐀'.repeat(31) + 'a.x.', host: '𐐀'.repeat(31) + 'a.x.' },
  { input: '127.00.0.1.', invalid: true },
  { input: '01.02.03.04', value: '01.02.03.04' },
  { input: 'café\u0301.example', invalid: true },
  {
    input: 'https://EXAMPLE.com.:443/p?q=a#b',
    host: 'example.com.',
    value: 'https://192.0.2.44/p?q=a#b',
  },
  { input: ' Unrooted ', host: 'Unrooted', lookupFails: true },
  { input: 'https://Example.test./path', host: 'example.test.', lookupFails: true },
];

const results = [];
for (const artifact of ['B7', 'D3', 'G9', 'H2', 'K4', 'M8', 'P2', 'S6', 'U5']) {
  const { resolveUrlIpv4 } = await import(`./implementations/${artifact}.ts`);
  const failures = [];

  for (const { input, host, invalid, lookupFails, value = address } of cases) {
    calls.length = 0;
    fault = lookupFails ? new Error('injected') : undefined;
    try {
      if (invalid) {
        await assert.rejects(resolveUrlIpv4(input), { code: 'ERR_INVALID_URL' });
      } else if (lookupFails) {
        await assert.rejects(resolveUrlIpv4(input), error => error === fault);
      } else {
        assert.equal(await resolveUrlIpv4(input), value);
      }
      assert.deepEqual(calls, host === undefined ? [] : [[host, { family: 4 }]]);
    } catch (error) {
      failures.push({ input, error: String(error), calls: [...calls] });
    }
  }

  results.push({ artifact, passed: cases.length - failures.length, failures });
}

console.log(JSON.stringify({ casesPerArtifact: cases.length, results }, null, 2));
if (results.some(result => result.failures.length > 0)) process.exitCode = 1;
