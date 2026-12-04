import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile, writeFile } from './durable-state.js';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';
import { readRecord, recordNames } from '../../src/platform/index.js';
import { joinFixture } from './join.js';
import { stopOwnedProcesses, stopProcess as stop } from './processes.js';

export function testRestackRestart(boundary: string, edit = '') {
  it(`recovers the actual factory after SIGKILL at ${boundary} ${edit} while preserving external changes`, async () => {
    const f = await joinFixture({
      inProcess: true,
      conflict: ['restack', 'conflict'].includes(boundary),
      automaticReview: boundary === 'recovery-send' ? false : undefined,
      restack: boundary === 'restack' ? { outcome: 'SIMPLE' } : undefined,
    });
    const { host, git } = f;
    const initial = JSON.parse(await readFile(host.configFile, 'utf8'));
    const protocol = {
      ...initial,
      hold: boundary,
      reconcileReview: boundary === 'recovery-send',
    };
    await host.save(protocol);
    const numbers = [3, 4];
    const key = createHash('sha256').update(JSON.stringify(numbers)).digest('hex');
    const directory = join(host.directory, 'joins', key);
    const layers = [
      { issue: 3, pr: 103, branch: 'D', prBase: 'B', commit: f.d, parent: git('rev-parse', 'B') },
      { issue: 4, pr: 104, branch: 'C', prBase: 'A', commit: f.c, parent: git('rev-parse', 'A') },
    ].map((layer) => ({
      ...layer,
      url: `https://github.com/rafaeltab/wallpaperdb/pull/${layer.pr}`,
    }));
    // Start the service with a join that was accepted before explicit planning.
    await writeFile(join(directory, 'request.json'), JSON.stringify({ numbers }));
    await writeFile(join(directory, 'seed.json'), JSON.stringify(layers));
    await writeFile(
      join(directory, 'boundary.json'),
      JSON.stringify({
        base: host.base,
        prBase: 'main',
        pin: host.base,
        landed: [],
      })
    );

    const marker = join(host.directory, 'held');
    const release = join(host.directory, 'release');
    const releaseRetarget = join(host.directory, 'release-base');
    const checkPublicationSetup = boundary === 'group' || boundary === 'remote';
    const holdRetargetOnRestart =
      boundary === 'recovery-send' || (['local', 'restack'].includes(boundary) && !edit);
    if (boundary === 'local' || boundary === 'remote') {
      const hook =
        boundary === 'local'
          ? join(host.repository, '.git/hooks/post-rewrite')
          : join(host.directory, 'remote.git/hooks/post-receive');
      await host.nodeCommand(
        'hold-hook',
        `const fs=require("fs"); fs.writeFileSync(${JSON.stringify(marker)}, "${boundary}"); const end=Date.now()+20000; while(!fs.existsSync(${JSON.stringify(release)})){ if(Date.now()>end)process.exit(1); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20); } fs.writeFileSync(${JSON.stringify(join(host.directory, 'released'))},"done");`,
        { path: hook }
      );
    }
    if (boundary === 'conflict') {
      const originalGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
      const rebaseHook = await host.nodeCommand(
        'hold-conflicting-rebase',
        `const fs=require('fs'); const args=process.argv.slice(2); const result=require('child_process').spawnSync(${JSON.stringify(originalGit)},args,{encoding:'utf8'}); if(args.includes('rebase')&&result.status!==0){fs.writeFileSync(${JSON.stringify(marker)},'conflict'); const end=Date.now()+20000; while(!fs.existsSync(${JSON.stringify(release)})){if(Date.now()>end)process.exit(1); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);} fs.writeFileSync(${JSON.stringify(join(host.directory, 'released'))},'done');} process.stdout.write(result.stdout??''); process.stderr.write(result.stderr??''); process.exit(result.status??1);
`
      );
      const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
      await writeFile(
        join(host.directory, 'git'),
        `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = rebase ]; then
    exec ${quote(rebaseHook)} "$@"
  fi
done
unset NODE_V8_COVERAGE
exec ${quote(originalGit)} "$@"
`,
        { mode: 0o700 }
      );
    }
    const socket = createServer().listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const address = socket.address();
    if (!address || typeof address === 'string') throw new Error('No address');
    await new Promise<void>((done) => socket.close(() => done()));
    const origin = `http://127.0.0.1:${address.port}`;
    const env = {
      ...process.env,
      ...host.mcpEnvironment,
      FACTORY_FIXTURE: host.configFile,
      FACTORY_PROJECT: host.repository,
      FACTORY_T3_PROJECT_ID: 'project-id',
      FACTORY_BASE: host.base,
      FACTORY_T3_BINARY: host.binary,
      FACTORY_STATE: host.directory,
      FACTORY_PORT: String(address.port),
      FACTORY_HOST: '127.0.0.1',
      FACTORY_PREREQUISITES: JSON.stringify([
        { issue: 3, pr: 103, commit: f.d },
        { issue: 4, pr: 104, commit: f.c },
      ]),
    };
    const children: ChildProcess[] = [];
    const launch = () => {
      const child = spawn(process.execPath, [resolve('dist/compiled/src/main.js')], {
        env,
        stdio: 'ignore',
        detached: true,
      });
      children.push(child);
      return child;
    };
    const ready = () =>
      vi.waitFor(async () => expect((await fetch(`${origin}/health`)).ok).toBe(true), {
        timeout: 10000,
        interval: 30,
      });
    const retainedJoinDirectory = async () => {
      const root = join(host.directory, 'joins');
      const [key, other] = (await recordNames(root)).filter((name) => /^[a-f0-9]{64}$/.test(name));
      if (!key || other) throw new Error('Expected exactly one retained join operation');
      return join(root, key);
    };
    let child = launch();
    try {
      await ready();
      let heldOperation: string | undefined;
      const held = async () => expect(await readFile(marker, 'utf8')).toBe(boundary);
      const setupWait = { timeout: 20000, interval: 30 };
      if (checkPublicationSetup) {
        const members = [101, 102, 103, 104];
        const stopped = () => child.exitCode !== null || child.signalCode !== null;
        let phase = 'retained join request';
        const waitForProgress = async <A>(name: string, check: () => Promise<A>) => {
          phase = name;
          const observed = await vi.waitFor(
            async () => (stopped() ? undefined : { value: await check() }),
            setupWait
          );
          if (!observed || stopped())
            throw new Error('Factory exited before the publication boundary');
          return observed.value;
        };
        try {
          const operation = await waitForProgress('retained join request', async () => {
            const directory = await retainedJoinDirectory();
            expect(await readRecord(directory, 'request.json')).toEqual({ numbers: [3, 4] });
            return directory;
          });
          heldOperation = operation;
          const intent = await waitForProgress('retained replay intent', async () => {
            const record = await readRecord(operation, 'intent.json');
            expect(record).toMatchObject({ numbers: [3, 4], members });
            return record;
          });
          if (boundary === 'group') {
            await waitForProgress('retained group claim', async () => {
              expect(await readRecord(operation, 'group-claim.json')).toEqual({ members });
            });
            await waitForProgress('held group POST', held);
            const live = JSON.parse(await readFile(join(host.directory, 'join-live.json'), 'utf8'));
            expect(live).toMatchObject({
              prs: { 104: { base: 'D' } },
              groups: [{ pull_requests: members.map((number) => ({ number })) }],
            });
          } else {
            await waitForProgress('held Git post-receive hook', held);
            const remoteHead = git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0];
            expect(remoteHead).not.toBe(f.c);
            expect(intent).toMatchObject({ replay: [{ branch: 'C', next: remoteHead }] });
          }
          expect(await readRecord(operation, 'complete.json')).toBeNull();
          expect(stopped()).toBe(false);
        } catch (cause) {
          const calls = await host.calls().catch(() => []);
          const tail = calls
            .slice(-8)
            .map(({ binary, args }) =>
              [
                binary,
                ...args.slice(0, 4).map((value: unknown) => String(value).slice(0, 80)),
              ].join(' ')
            );
          throw new Error(
            `Waiting for ${phase}. Factory exit: ${child.exitCode ?? child.signalCode ?? 'running'}. Recent fixture calls: ${tail.join(', ')}`,
            { cause }
          );
        }
      } else {
        try {
          await vi.waitFor(held, setupWait);
        } catch (cause) {
          throw new Error(`Waiting for retained join at ${boundary}`, {
            cause,
          });
        }
      }
      await stop(child);
      if (checkPublicationSetup) expect(child.signalCode).toBe('SIGKILL');
      expect((await Effect.runPromise(f.reopen().inspect(5))).blockersReady).toBe(false);
      if (heldOperation || holdRetargetOnRestart || (boundary === 'base' && !edit)) {
        heldOperation ??= await retainedJoinDirectory();
        expect(await readRecord(heldOperation, 'request.json')).toEqual({ numbers: [3, 4] });
        expect(await readRecord(heldOperation, 'complete.json')).toBeNull();
      }
      await writeFile(release, 'release controlled endpoint');
      await vi.waitFor(
        async () => expect(await readFile(join(host.directory, 'released'), 'utf8')).toBeTruthy(),
        { timeout: 10000, interval: 30 }
      );
      const attempt = git('worktree', 'list', '--porcelain')
        .split('\n')
        .find((line) => line.startsWith('worktree ') && line.includes('/replay-'))
        ?.slice(9);
      if (edit === 'dirty' || edit === 'commit') {
        if (!attempt) throw new Error('Missing automatic worktree');
        await writeFile(
          join(attempt, boundary === 'conflict' ? 'shared.txt' : 'operator.txt'),
          'preserve operator change'
        );
        if (edit === 'commit') {
          git('-C', attempt, 'add', 'operator.txt');
          git('-C', attempt, 'commit', '-m', 'Operator change');
        }
      }
      if (edit === 'remote')
        git(`--git-dir=${join(host.directory, 'remote.git')}`, 'update-ref', 'refs/heads/C', f.d);
      if (['base', 'group', 'ci'].includes(edit)) {
        const path = join(host.directory, 'join-live.json');
        const live = JSON.parse(await readFile(path, 'utf8'));
        if (edit === 'base') live.prs['104'].base = 'B';
        if (edit === 'group') live.groups[0].pull_requests.pop();
        if (edit === 'ci') live.newCI = 'FAILURE';
        await writeFile(path, JSON.stringify(live));
      }
      if (holdRetargetOnRestart) await host.save({ ...protocol, holds: ['base'] });
      child = launch();
      await ready();
      if (holdRetargetOnRestart && heldOperation) {
        await vi.waitFor(
          async () =>
            expect(await readFile(join(host.directory, 'held-base'), 'utf8')).toBe('base'),
          { timeout: 30000, interval: 30 }
        );
        expect(await readRecord(heldOperation, 'intent.json')).toMatchObject({ numbers: [3, 4] });
        expect(await readRecord(heldOperation, 'complete.json')).toBeNull();
        expect((await Effect.runPromise(f.reopen().inspect(5))).blockersReady).toBe(false);
        await writeFile(releaseRetarget, 'Observed the published head before completion');
      }
      if (edit) {
        // Exercise recovery through the public driving port as well as startup.
        const ports = f.reopen();
        if (!ports.reconcile || !ports.recoveries) throw new Error('Missing recovery ports');
        await Effect.runPromise(ports.reconcile());
        expect((await Effect.runPromise(f.reopen().inspect(5))).blockersReady).toBe(false);
        if (edit === 'dirty' || edit === 'commit') {
          expect(
            await readFile(
              join(attempt ?? '', boundary === 'conflict' ? 'shared.txt' : 'operator.txt'),
              'utf8'
            )
          ).toBe('preserve operator change');
          expect(git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0]).toBe(f.c);
        }
        if (edit === 'dirty')
          expect(await Effect.runPromise(ports.recoveries())).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                active: false,
                progress: expect.stringContaining(
                  boundary === 'conflict'
                    ? 'lacks a retained conflict snapshot'
                    : 'operator reconciliation'
                ),
              }),
            ])
          );
        if (edit === 'remote')
          expect(git('ls-remote', '--heads', 'origin', 'refs/heads/C').split(/\s/)[0]).toBe(f.d);
        if (edit === 'base' || edit === 'group') {
          const live = JSON.parse(await readFile(join(host.directory, 'join-live.json'), 'utf8'));
          if (edit === 'base') expect(live.prs['104'].base).toBe('B');
          if (edit === 'group')
            expect(
              live.groups[0].pull_requests.map((item: { number: number }) => item.number)
            ).toEqual([101, 102, 103]);
        }
        return;
      }
      const completion = await vi.waitFor(
        async () => {
          if (heldOperation) {
            const certificate = await readRecord(heldOperation, 'complete.json');
            expect(
              certificate,
              'Restarted Factory did not complete the retained join'
            ).toMatchObject({
              commit: expect.stringMatching(/^[a-f0-9]{40}$/),
            });
            return certificate;
          }
          expect((await Effect.runPromise(f.reopen().inspect(5))).blockersReady).toBe(true);
          return undefined;
        },
        { timeout: 30000, interval: 30 }
      );
      const observed = await Effect.runPromise(f.reopen().inspect(5));
      const head = observed.prerequisite?.base;
      expect(head).toBeTruthy();
      if (heldOperation) {
        expect(observed.blockersReady).toBe(true);
        expect(completion).toMatchObject({ commit: head });
      }
      expect(git('log', '--format=%s', `${host.base}..${head}`)).toBe('C\nD\nB\nA');
      expect(git('rev-list', '--merges', `${host.base}..${head}`)).toBe('');
      expect(git('ls-remote', '--heads', 'origin', 'refs/heads/D').split(/\s/)[0]).toBe(f.d);
      expect(git('show', `${head}:B.txt`)).toBe('B');
      if (boundary !== 'restack') expect(git('show', `${head}:C.txt`)).toBe('C');
      const live = JSON.parse(await readFile(join(host.directory, 'join-live.json'), 'utf8'));
      expect(live.prs['104'].base).toBe('D');
      expect(live.groups[0].pull_requests.map((item: { number: number }) => item.number)).toEqual([
        101, 102, 103, 104,
      ]);
      const calls = await host.calls();
      if (boundary === 'recovery-send')
        expect(
          calls.filter(
            (call) => call.args[1] === 'send' && call.args[3]?.includes('Restack reconciliation ')
          )
        ).toHaveLength(1);
      expect(
        calls.filter(
          (call) =>
            call.args[1] === 'start' &&
            !call.args[3]?.includes('Automatic replay review.') &&
            !call.args.includes('--help') &&
            call.args.includes('--title')
        ).length
      ).toBe(boundary === 'restack' ? 1 : 0);
      expect(
        calls.filter(
          (call) =>
            call.args.includes('repos/rafaeltab/wallpaperdb/stacks') && call.args.includes('POST')
        )
      ).toHaveLength(1);
      if (boundary === 'local')
        expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(3);
      process.stdout.write(
        `Restack SIGKILL recovery ${boundary}: ${JSON.stringify({ head, target: live.prs['104'].base, members: live.groups[0].pull_requests, ready: observed.blockersReady, storage: 'production journal', protocols: 'controlled GitHub/T3/CI; operator asserted prerequisite reviews', landing: false })}\n`
      );
    } finally {
      await writeFile(release, 'cleanup');
      if (holdRetargetOnRestart) await writeFile(releaseRetarget, 'cleanup');
      await stopOwnedProcesses(children);
      await f.close();
    }
  });
}
