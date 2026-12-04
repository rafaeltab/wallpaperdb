import { mock } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const calls = [];
const ip = '192.0.2.44';
const fault = new Error('test DNS failure');
let rejectLookup = false;
mock.module('node:dns/promises', { namedExports: {
  lookup: async (name, options) => {
    calls.push([name, options?.family]);
    if (rejectLookup) throw fault;
    return { address: ip, family: 4 };
  }
}});
const { resolveUrlIpv4 } = await import(pathToFileURL(resolve(process.argv[2])));
const long = ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(61)].join('.');
const url = 'postgres://u:p@Db.Example.:5432/name?q=x#f';
const groups = [
  [['\t MiXeD.Example\n', 'MiXeD.Example'], [' DevBox ', 'DevBox']],
  [['\u00a0Café.Example\u00a0', 'Café.Example']],
  [[' A.B. ', 'A.B.']],
  [[' LoCaLhOsT. ', 'LoCaLhOsT.']],
  [['Box.', null]],
  [['foo.example..', null], ['.', null]],
  [[long + '.', long + '.'], [long + 'e.', null], ['a'.repeat(64) + '.com.', null], ['a-.com.', null], ['a..com.', null]],
  [['app.123.', null], ['app.123', null]],
  [[' 127.0.0.12 ', false, '127.0.0.12'], ['127.0.0.12', false, '127.0.0.12']],
  [['192.0.2.44.', null]],
  [[url, new URL(url).hostname, 'postgres://u:p@192.0.2.44:5432/name?q=x#f']],
  [[' missing.Example. ', 'missing.Example.', fault]]
];
const results = [];
for (const [index, cases] of groups.entries()) {
  const failures = [];
  for (const [input, host, expected = ip] of cases) {
    calls.length = 0;
    rejectLookup = expected === fault;
    try {
      if (host === null) await assert.rejects(() => resolveUrlIpv4(input), { code: 'ERR_INVALID_URL' });
      else if (rejectLookup) await assert.rejects(() => resolveUrlIpv4(input), err => err === fault);
      else assert.equal(await resolveUrlIpv4(input), expected);
      assert.deepEqual(calls, typeof host === 'string' ? [[host, 4]] : []);
    } catch (e) { failures.push({ input, error: String(e), calls: [...calls] }); }
  }
  results.push({ group: index + 1, passed: !failures.length, failures });
}
console.log(JSON.stringify({ score: results.filter(r => r.passed).length, results }, null, 2));
