import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { t3ObserverCredential } from '../src/adapters/t3/index.js';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures';

it(
  'provisions one private read-only credential, reuses it after restart and replaces it before expiry or after rejection',
  drivenAdapterIntegrationTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-observer-credential-'));
    const binary = join(directory, 't3');
    const log = join(directory, 'calls');
    const counter = join(directory, 'counter');
    let now = Date.now();
    await writeFile(
      binary,
      `#!/usr/bin/env node
import {readFileSync,writeFileSync,appendFileSync} from 'node:fs';
const args=process.argv.slice(2); appendFileSync(${JSON.stringify(log)},JSON.stringify(args)+'\\n');
if(args.slice(0,3).join(' ')==='auth session issue') {
let count=0;try{count=Number(readFileSync(${JSON.stringify(counter)},'utf8'));}catch{}
writeFileSync(${JSON.stringify(counter)},String(++count));
console.log(JSON.stringify({sessionId:'session-'+count,token:'controlled-token-'+count,scopes:['orchestration:read'],method:'bearer-access-token',expiresAt:new Date(Date.now()+30*86400000).toISOString()}));
} else if(args.slice(0,3).join(' ')==='auth session revoke') console.log('Revoked'); else process.exit(1);
`,
      { mode: 0o700 }
    );
    const configuration = {
      binary,
      project: directory,
      directory: join(directory, 'private'),
      origin: 'http://127.0.0.1:3773',
      now: () => now,
      report: () => undefined,
    };
    try {
      const credential = t3ObserverCredential(configuration);
      const first = await Promise.all([credential(), credential()]);
      expect(first[0]).toEqual(first[1]);
      expect(first[0].token).toBe('controlled-token-1');
      expect((await stat(join(configuration.directory, 'session'))).mode & 0o777).toBe(0o600);
      const reopened = t3ObserverCredential(configuration);
      const reused = await reopened();
      expect(reused.token).toBe(first[0].token);
      expect(reused.replaced.aborted).toBe(false);
      now += 29.5 * 86400000;
      expect((await reopened()).token).toBe('controlled-token-2');
      expect(reused.replaced.aborted).toBe(true);
      now = Date.now();
      expect((await reopened(true)).token).toBe('controlled-token-3');
      const calls: string[][] = (await readFile(log, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(calls.filter((args) => args[2] === 'issue')).toHaveLength(3);
      expect(
        calls
          .filter((args) => args[2] === 'issue')
          .every(
            (args) => args.includes('orchestration:read') && !args.includes('orchestration:operate')
          )
      ).toBe(true);
      expect(calls.filter((args) => args[2] === 'revoke').map((args) => args[3])).toEqual([
        'session-1',
        'session-2',
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it(
  'reuses the session while the T3 runtime is unavailable and reissues it after the runtime changes',
  drivenAdapterIntegrationTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-observer-runtime-'));
    const log = join(directory, 'calls');
    const runtime = async (name: string) => {
      const binary = join(directory, name, 't3');
      await mkdir(join(directory, name));
      await writeFile(
        binary,
        `#!/usr/bin/env node
import {appendFileSync} from 'node:fs';
const args=process.argv.slice(2); appendFileSync(${JSON.stringify(log)},JSON.stringify([${JSON.stringify(name)},...args])+'\\n');
if(args.slice(0,3).join(' ')==='auth session issue') console.log(JSON.stringify({sessionId:'session-${name}',token:'token-${name}',scopes:['orchestration:read'],method:'bearer-access-token',expiresAt:new Date(Date.now()+30*86400000).toISOString()}));
else if(args.slice(0,3).join(' ')==='auth session revoke') console.log('Revoked'); else process.exit(1);
`,
        { mode: 0o700 }
      );
      return binary;
    };
    const versions = { old: await runtime('old'), current: await runtime('current') };
    let active = versions.old;
    let unavailable = false;
    try {
      const credential = t3ObserverCredential({
        binary: async () => {
          if (unavailable) throw new Error('T3 runtime state is missing');
          return active;
        },
        project: directory,
        directory: join(directory, 'private'),
        origin: 'http://127.0.0.1:3773',
        report: () => undefined,
      });
      const first = await credential();
      expect(first.token).toBe('token-old');
      expect((await credential()).token).toBe('token-old');
      unavailable = true;
      expect((await credential()).token).toBe('token-old');
      await expect(credential(true)).rejects.toThrow('T3 runtime state is missing');
      unavailable = false;

      active = versions.current;
      expect((await credential()).token).toBe('token-current');
      expect(first.replaced.aborted).toBe(true);
      expect(JSON.parse(await readFile(join(directory, 'private', 'session'), 'utf8')).binary).toBe(
        versions.current
      );
      const calls: string[][] = (await readFile(log, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(calls.map(([name, , , method, id]) => [name, method, id])).toEqual([
        ['old', 'issue', '--scope'],
        ['current', 'issue', '--scope'],
        ['current', 'revoke', 'session-old'],
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it(
  'keeps the valid session and backs off when reissuing through a new runtime fails',
  drivenAdapterIntegrationTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-observer-reissue-'));
    const log = join(directory, 'calls');
    const runtime = async (name: string, issues: boolean) => {
      const binary = join(directory, name, 't3');
      await mkdir(join(directory, name));
      await writeFile(
        binary,
        `#!/usr/bin/env node
import {appendFileSync} from 'node:fs';
const args=process.argv.slice(2); appendFileSync(${JSON.stringify(log)},JSON.stringify([${JSON.stringify(name)},...args])+'\\n');
if(${issues}&&args.slice(0,3).join(' ')==='auth session issue') console.log(JSON.stringify({sessionId:'session-${name}',token:'token-${name}',scopes:['orchestration:read'],method:'bearer-access-token',expiresAt:new Date(Date.now()+30*86400000).toISOString()}));
else process.exit(1);
`,
        { mode: 0o700 }
      );
      return binary;
    };
    let active = await runtime('old', true);
    let now = Date.now();
    const reports: unknown[] = [];
    try {
      const credential = t3ObserverCredential({
        binary: async () => active,
        project: directory,
        directory: join(directory, 'private'),
        origin: 'http://127.0.0.1:3773',
        now: () => now,
        report: (error) => reports.push(error),
      });
      const first = await credential();
      active = await runtime('starting', false);

      expect((await credential()).token).toBe('token-old');
      expect((await credential()).token).toBe('token-old');
      expect(first.replaced.aborted).toBe(false);
      expect(reports).toHaveLength(1);
      const issues = async () =>
        (await readFile(log, 'utf8'))
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
          .filter(([name, , , method]) => name === 'starting' && method === 'issue');
      expect(await issues()).toHaveLength(1);

      now += 60000;
      expect((await credential()).token).toBe('token-old');
      expect(await issues()).toHaveLength(2);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);
