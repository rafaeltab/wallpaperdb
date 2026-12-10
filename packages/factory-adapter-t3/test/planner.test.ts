import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';
import { T3RuntimeUnavailable, plannerState, t3Planner } from '../src/index.js';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import type { PlanningInput } from '@wallpaperdb/factory-capabilities/plan';
import type { Status } from '@wallpaperdb/factory-capabilities/job';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures';
it(
  'allows a fresh planner request after capabilities fail before a launch is sent',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    const execution = {
      model: 'gpt-6.2-sol',
      effort: 'high',
      mode: 'fast' as const,
      permissionLevel: 'auto' as const,
    };
    const config = {
      binary: host.binary,
      project: host.repository,
      projectId: 'project-id',
      ...host.mcp,
      stateDirectory: `${host.directory}/planner-state`,
      readExecution: async () => execution,
    };
    const input = {
      issues: [],
      job: { kind: 'empty' as const },
      capacity: { concurrency: 1, admission: 1 },
    };
    let handoffs = 0;
    const prepared = Effect.sync(() => {
      handoffs++;
    });
    try {
      await host.save({
        planner: { proposal: { selected: [], deferred: [] } },
        executionCatalog: {
          runtimeMode: 'full-access',
          providers: [
            { providerInstanceId: 'codex', constraints: ['Temporarily unavailable'], models: [] },
          ],
        },
      });
      await expect(
        Effect.runPromise(
          t3Planner(config).propose(input, { requestId: 'preflight-failed', prepared })
        )
      ).rejects.toMatchObject({ _tag: 'Unavailable' });
      expect(
        (await host.calls()).filter((call) => call.args[1] === 't3_thread_launch')
      ).toHaveLength(0);
      expect(handoffs).toBe(0);
      expect(await Effect.runPromise(t3Planner(config).ownership(false))).toBeUndefined();
      await host.save({ planner: { proposal: { selected: [], deferred: [] } } });
      expect(
        await Effect.runPromise(
          t3Planner(config).propose(input, { requestId: 'preflight-recovered', prepared })
        )
      ).toEqual({ selected: [], deferred: [] });
      expect(handoffs).toBe(1);
      expect(
        (await host.calls()).filter((call) => call.args[1] === 't3_thread_launch')
      ).toHaveLength(1);
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);
it(
  'captures planner execution settings and reconciles them after the factory configuration changes',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    const execution = {
      model: 'gpt-6.2-sol',
      effort: 'high',
      mode: 'fast' as const,
      permissionLevel: 'auto' as const,
    };
    const config = {
      binary: host.binary,
      project: host.repository,
      projectId: 'project-id',
      ...host.mcp,
      stateDirectory: `${host.directory}/planner-state`,
    };
    const input = {
      issues: [],
      job: { kind: 'empty' as const },
      capacity: { concurrency: 1, admission: 1 },
    };
    try {
      await host.save({ planner: { proposal: { selected: [], deferred: [] } } });
      const adapter = t3Planner({ ...config, readExecution: async () => execution });
      expect(
        await Effect.runPromise(adapter.propose(input, { requestId: 'configured-preview' }))
      ).toEqual({ selected: [], deferred: [] });
      const reopened = t3Planner({
        ...config,
        readExecution: async () => ({ ...execution, model: 'gpt-6.1-sol' }),
      });
      expect(await Effect.runPromise(reopened.ownership(false))).toMatchObject({ execution });
      expect(
        await Effect.runPromise(reopened.propose(input, { requestId: 'configured-preview' }))
      ).toEqual({ selected: [], deferred: [] });
      expect(
        (await host.calls()).filter((call) => call.args[1] === 't3_thread_launch')
      ).toHaveLength(1);
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);
it(
  'launches and reconciles the planner on Claude when the factory selects it',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    const execution = {
      provider: 'claudeAgent' as const,
      model: 'claude-opus-5-5',
      effort: 'high',
      mode: 'fast' as const,
      ultracode: false,
      permissionLevel: 'auto' as const,
    };
    try {
      await host.save({
        planner: { proposal: { selected: [], deferred: [] } },
        executionCatalog: {
          runtimeMode: 'full-access',
          providers: [
            {
              providerInstanceId: 'claudeAgent',
              constraints: [],
              models: [
                {
                  id: 'claude-opus-5-5',
                  options: [
                    { id: 'effort', values: ['high'] },
                    { id: 'ultracode', values: [false, true] },
                    { id: 'fastMode', values: [false, true] },
                  ],
                },
              ],
            },
          ],
        },
      });
      const adapter = t3Planner({
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
        ...host.mcp,
        stateDirectory: `${host.directory}/planner-state`,
        readExecution: async () => execution,
      });
      expect(
        await Effect.runPromise(
          adapter.propose(
            { issues: [], job: { kind: 'empty' }, capacity: { concurrency: 1, admission: 1 } },
            { requestId: 'claude-preview' }
          )
        )
      ).toEqual({ selected: [], deferred: [] });
      const launch = (await host.calls()).find((call) => call.args[1] === 't3_thread_launch');
      if (!launch) throw new Error('Missing planner launch');
      expect(JSON.parse(launch.args[2]).modelSelection).toEqual({
        instanceId: 'claudeAgent',
        model: 'claude-opus-5-5',
        options: [
          { id: 'effort', value: 'high' },
          { id: 'fastMode', value: true },
          { id: 'ultracode', value: false },
        ],
      });
      expect(await Effect.runPromise(adapter.ownership(false))).toMatchObject({
        execution,
        observedExecution: {
          provider: 'claudeAgent',
          model: 'claude-opus-5-5',
          effort: 'high',
          serviceTier: null,
          fastMode: true,
          ultracode: false,
          permissionLevel: 'auto',
        },
      });
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);
it(
  'launches and reconciles the planner on Antigravity when the factory selects it',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    const execution = {
      provider: 'antigravity' as const,
      model: 'gemini-4-neon',
      effort: 'high',
      mode: null,
      permissionLevel: 'full-access' as const,
    };
    try {
      await host.save({
        planner: { proposal: { selected: [], deferred: [] } },
        executionCatalog: {
          runtimeMode: 'full-access',
          providers: [
            {
              providerInstanceId: 'antigravity',
              constraints: [],
              runtimeModes: ['approval-required', 'auto-accept-edits', 'full-access'],
              models: [
                {
                  id: 'gemini-4-neon',
                  options: [{ id: 'thought_level', values: ['low', 'medium', 'high', 'xhigh'] }],
                },
              ],
            },
          ],
        },
      });
      const adapter = t3Planner({
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
        ...host.mcp,
        stateDirectory: `${host.directory}/planner-state`,
        readExecution: async () => execution,
      });
      expect(
        await Effect.runPromise(
          adapter.propose(
            { issues: [], job: { kind: 'empty' }, capacity: { concurrency: 1, admission: 1 } },
            { requestId: 'antigravity-preview' }
          )
        )
      ).toEqual({ selected: [], deferred: [] });
      const launch = (await host.calls()).find((call) => call.args[1] === 't3_thread_launch');
      if (!launch) throw new Error('Missing planner launch');
      expect(JSON.parse(launch.args[2]).modelSelection).toEqual({
        instanceId: 'antigravity',
        model: 'gemini-4-neon',
        options: [{ id: 'thought_level', value: 'high' }],
      });
      const owned = await Effect.runPromise(adapter.ownership(false));
      expect(owned?.execution).toEqual(execution);
      expect(owned?.observedExecution).toEqual({
        provider: 'antigravity',
        model: 'gemini-4-neon',
        effort: 'high',
        serviceTier: null,
        permissionLevel: 'full-access',
      });
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);
it(
  'does not accept a planner thread bound to a different provider',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      await host.save({
        planner: { proposal: { selected: [], deferred: [] }, reportedProvider: 'claudeAgent' },
      });
      const adapter = t3Planner({
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
        ...host.mcp,
        stateDirectory: `${host.directory}/planner-state`,
        readExecution: async () => ({
          model: 'gpt-6.2-sol',
          effort: null,
          mode: null,
          permissionLevel: null,
        }),
      });
      await expect(
        Effect.runPromise(
          adapter.propose(
            { issues: [], job: { kind: 'empty' }, capacity: { concurrency: 1, admission: 1 } },
            { requestId: 'wrong-provider' }
          )
        )
      ).rejects.toMatchObject({ _tag: 'Unavailable' });
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);
it(
  'preserves included issues in concrete PR bases from the planner',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    const proposal = {
      selected: [],
      deferred: [],
      additions: [
        {
          id: 'implementation-580',
          kind: 'implement',
          issue: 580,
          reason: 'Implement on an eligible comparison',
          dependsOn: [],
          base: { kind: 'pr', issue: 577, pr: 700, head: 'b'.repeat(40), includes: [578] },
        },
      ],
    };
    try {
      const adapter = t3Planner({
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
        ...host.mcp,
        stateDirectory: `${host.directory}/planner-state`,
      });
      await host.save({ planner: { proposal } });
      const result = await Effect.runPromise(
        adapter.propose({
          issues: [],
          job: { kind: 'empty' },
          capacity: { concurrency: 1, admission: 1 },
          maximumSelections: 1,
        })
      );
      expect(result).toEqual(proposal);
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);
it(
  'translates a bound assistant proposal and rejects malformed or user messages',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    const proposal = {
      selected: [{ issue: 580, reason: 'Thin end-to-end preview', includeCodeFromIssues: [] }],
      deferred: [],
    };
    try {
      const adapter = t3Planner({
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
        ...host.mcp,
        stateDirectory: `${host.directory}/planner-state`,
      });
      const input = {
        issues: [
          {
            metadata: {
              number: 580,
              url: 'https://github.com/rafaeltab/wallpaperdb/issues/580',
              title: 'Preview',
              open: true,
              candidate: true,
              labels: ['ready-for-agent'],
              assignees: [],
              projectStatus: null,
              projectPriority: null,
              projectSize: null,
              commentCount: 1,
              blockers: [],
              parents: [],
              pullRequests: [],
            },
            number: 580,
            url: 'https://github.com/rafaeltab/wallpaperdb/issues/580',
            title: 'Large spec context',
            body: 'x'.repeat(15000),
            author: 'rafaeltab',
            open: true,
            labels: ['ready-for-agent'],
            comments: [{ author: 'rafaeltab', body: 'Preview only; preserve this scope' }],
            blockers: [577],
            parents: [571],
            blockersReady: true,
            prerequisiteEvidence: 'Verified prerequisite commit and independent reviews',
          },
        ],
        job: {
          kind: 'job' as const,
          intent: {
            id: 'parked',
            issue: 579,
            issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/579',
            base: 'a'.repeat(40),
            context: 'Existing implementation scope',
            branch: 'factory/579',
            createdAt: 0,
            expectedStage: 'implementation' as const,
          },
          execution: { kind: 'absent' as const },
          elapsedMs: 100,
          resume: { index: 0, questionId: 'pending-question' },
        },
        capacity: { concurrency: 1 as const, admission: 1 as const },
      };
      await host.save({ planner: { proposal } });
      expect(await Effect.runPromise(adapter.propose(input))).toEqual(proposal);
      expect(
        JSON.parse(await readFile(`${host.directory}/planner.json`, 'utf8')).prompt
      ).not.toContain('Preview only; preserve this scope');
      const sent = JSON.parse(await readFile(`${host.directory}/planner.json`, 'utf8')).prompt;
      expect(sent).toContain('# Running issues\n\n- #579: parked');
      const retainedRebase = {
        id: 'existing-rebase',
        kind: 'rebase',
        reason: 'Publish an existing PR',
        topic: { kind: 'action', id: 'published-implementation' },
        destination: { kind: 'branch', branch: 'main' },
        dependsOn: ['published-implementation'],
      } as const;
      const dependentRebase = {
        id: 'dependent-rebase',
        kind: 'rebase',
        reason: 'Follow the retained rebase',
        topic: { kind: 'pr', pr: 701, head: 'c'.repeat(40) },
        destination: { kind: 'action', id: retainedRebase.id },
        dependsOn: [retainedRebase.id],
      };
      const explicit = {
        selected: [],
        deferred: [],
        additions: [
          dependentRebase,
          {
            id: 'implementation-580',
            kind: 'implement',
            issue: 580,
            reason: 'Use the rewritten PR',
            dependsOn: [retainedRebase.id],
            base: { kind: 'action', id: retainedRebase.id, issue: 577, includes: [578] },
          },
        ],
      };
      const active = {
        action: {
          id: 'published-implementation',
          kind: 'implement',
          issue: 577,
          reason: 'Retained work',
          base: { kind: 'main' },
          dependsOn: [],
        },
        state: 'published',
        result: {
          kind: 'published-pr',
          pr: 700,
          url: 'https://github.com/rafaeltab/wallpaperdb/pull/700',
          head: 'b'.repeat(40),
        },
      } satisfies NonNullable<PlanningInput['actionPlan']>[number];
      const failed = {
        action: { ...active.action, id: 'failed-implementation', issue: 575 },
        state: 'failed',
        reason: 'Superseded comparison',
      } satisfies NonNullable<PlanningInput['actionPlan']>[number];
      const history = Array.from({ length: 550 }, (_, index) => ({
        ...active,
        action: {
          ...active.action,
          id: `older-action-${index}`,
          issue: index + 1000,
          reason: index < 8 ? 'unneeded rationale '.repeat(800) : 'Previous work',
        },
      }));
      const queued = {
        action: {
          ...active.action,
          id: 'queued-action',
          issue: 580,
          dependsOn: ['existing-rebase'],
        },
        state: 'queued',
      } satisfies NonNullable<PlanningInput['actionPlan']>[number];
      await host.save({ planner: { proposal: explicit } });
      expect(
        await Effect.runPromise(
          adapter.propose({
            ...input,
            capacity: { concurrency: 5, admission: -1, occupied: 3 },
            maximumSelections: 0,
            publicationSources: [{ issue: 578, pr: 702 }],
            actionPlan: [
              ...history,
              active,
              failed,
              queued,
              {
                ...queued,
                action: {
                  ...queued.action,
                  id: 'ready-queued',
                  issue: 581,
                  dependsOn: ['published-implementation'],
                },
              },
              { action: retainedRebase, state: 'running' },
            ],
          })
        )
      ).toEqual(explicit);
      const explicitPrompt = JSON.parse(
        await readFile(`${host.directory}/planner.json`, 'utf8')
      ).prompt;
      const request = explicitPrompt.match(/^Request: (.+)$/m)?.[1];
      expect(JSON.parse(request ?? '{}')).toMatchObject({
        capacity: { concurrency: 5, admission: -1, occupied: 3 },
        maximumSelections: 0,
        publicationSources: [{ issue: 578, pr: 702 }],
        availableCode: [],
      });
      expect(explicitPrompt).toContain(
        'Concurrency limits how much Factory runs at once, not how much you may propose.'
      );
      expect(explicitPrompt).toContain(
        'capacity.occupied counts the work holding a slot now: reserved or admitted implementation jobs until they are ready, landed or cancelled, including review, publication and CI waits, except parked jobs that are not resuming and CI waits whose exact PR head has a queued or running CI repair; conflict resolutions holding a slot; and CI repairs holding a slot, including a stopped repair whose slot release is unconfirmed. Managed rebases and queued actions hold no slot.'
      );
      expect(explicitPrompt).toContain(
        'Proposing modestly more implementations than the free slots is fine because Factory queues the excess and starts it in plan order as slots free. Do not propose wildly more than the limit, such as 50 with a limit of 5.'
      );
      expect(explicitPrompt).toContain(
        'maximumSelections is the remaining admission allowance, already reduced by queued implementations with a concrete base in the action plan; do not subtract them again. Count new implementations with a concrete main or PR base toward maximumSelections.'
      );
      expect(explicitPrompt).not.toMatch(/maximumSelections[^.]*concurrency/);
      expect(explicitPrompt).toContain(
        'An implementation with a rebase result as its base does not count toward that limit.'
      );
      expect(explicitPrompt).not.toContain(
        'Select at most maximumSelections distinct authorized Candidate issues'
      );
      expect(explicitPrompt).toContain('published-implementation');
      expect(explicitPrompt).toContain(JSON.stringify(active.result));
      expect(explicitPrompt).toContain('queued-action');
      const [records] = explicitPrompt.split('# Action plan\n\n')[1].split('\n');
      expect(JSON.parse(records)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            action: expect.objectContaining({ id: 'queued-action' }),
            state: 'waiting',
          }),
          expect.objectContaining({
            action: expect.objectContaining({ id: 'ready-queued' }),
            state: 'queued',
          }),
        ])
      );
      expect(explicitPrompt).toContain('"id":"existing-rebase","kind":"rebase"');
      expect(explicitPrompt).toContain('"topic":{"kind":"action","id":"published-implementation"}');
      expect(explicitPrompt).toContain('"destination":{"kind":"branch","branch":"main"}');
      expect(explicitPrompt).toContain('Some action records were omitted');
      expect(explicitPrompt).not.toContain('unneeded rationale');
      expect(explicitPrompt).not.toContain('failed-implementation');
      expect(explicitPrompt.length).toBeLessThanOrEqual(120000);
      for (const patch of [
        { role: 'user' },
        { malformed: true },
        {
          proposal: {
            selected: [{ issue: 580, reason: 'Legacy execution', dependsOn: [], conflicts: [] }],
            deferred: [],
          },
        },
        { status: 'failed' },
        { responseRequestId: 'stale-request' },
      ]) {
        await host.save({ planner: { proposal, ...patch } });
        await expect(Effect.runPromise(adapter.propose(input))).rejects.toMatchObject({
          _tag: 'Unavailable',
        });
      }
      await host.save({ planner: { proposal, status: 'running' } });
      const observations = (await host.calls()).filter((call) => call.args[1] === 'show').length;
      const abort = new AbortController();
      const pending = Effect.runPromise(adapter.propose(input), { signal: abort.signal });
      await Promise.all([
        expect(pending).rejects.toBeDefined(),
        (async () => {
          try {
            await expect
              .poll(
                async () => (await host.calls()).filter((call) => call.args[1] === 'show').length
              )
              .toBeGreaterThan(observations);
          } finally {
            abort.abort();
          }
        })(),
      ]);
      const starts = (await host.calls()).filter((call) => call.args[1] === 'start').length;
      await expect(
        Effect.runPromise(
          t3Planner({
            binary: host.binary,
            project: host.repository,
            projectId: 'project-id',
            ...host.mcp,
            stateDirectory: `${host.directory}/planner-state`,
          }).propose(input),
          { signal: AbortSignal.timeout(5000) }
        )
      ).rejects.toMatchObject({
        _tag: 'Unavailable',
        cause: expect.objectContaining({
          message: 'Previous advisory planner is still outstanding',
        }),
      });
      expect((await host.calls()).filter((call) => call.args[1] === 'start')).toHaveLength(starts);
      await host.save({
        planner: {
          proposal,
          status: 'completed',
          runId: 'unrelated-run',
          responseRequestId: 'wrong-request',
        },
      });
      await expect(Effect.runPromise(adapter.propose(input))).rejects.toMatchObject({
        _tag: 'Unavailable',
      });
      expect((await host.calls()).filter((call) => call.args[1] === 'start')).toHaveLength(starts);
      await host.save({ planner: { proposal, status: 'completed' } });
      const changed = { ...input, capacity: { concurrency: 2, admission: 1 } };
      expect(await Effect.runPromise(adapter.propose(changed))).toEqual(proposal);
      expect(JSON.parse(await readFile(`${host.directory}/planner.json`, 'utf8')).capacity).toEqual(
        changed.capacity
      );
      expect((await host.calls()).filter((call) => call.args[1] === 'start')).toHaveLength(
        starts + 1
      );
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);

it(
  'retains uncertain launch responsibility after a lost start response',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      await host.save({ planner: { lostStart: true } });
      const adapter = t3Planner({
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
        ...host.mcp,
        stateDirectory: `${host.directory}/planner-state`,
      });
      const input = {
        issues: [],
        job: { kind: 'empty' as const },
        capacity: { concurrency: 1 as const, admission: 1 as const },
      };
      await expect(Effect.runPromise(adapter.propose(input))).rejects.toMatchObject({
        _tag: 'Unavailable',
      });
      expect(
        JSON.parse(await readFile(`${host.directory}/planner.json`, 'utf8')).prompt
      ).not.toContain('Preview only; preserve this scope');
      await host.save({ planner: { proposal: { selected: [], deferred: [] } } });
      await expect(
        Effect.runPromise(
          t3Planner({
            binary: host.binary,
            project: host.repository,
            projectId: 'project-id',
            ...host.mcp,
            stateDirectory: `${host.directory}/planner-state`,
          }).propose(input)
        )
      ).rejects.toMatchObject({
        _tag: 'Unavailable',
        cause: expect.objectContaining({
          message: 'Planner launch is uncertain; operator reconciliation required',
        }),
      });
      expect((await host.calls()).filter((call) => call.args[1] === 'start')).toHaveLength(1);
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);

it(
  'retires a launch the unavailable T3 runtime prevented and permits a fresh proposal',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    let available = true;
    let resolutions = 0;
    try {
      const config = {
        binary: async () => {
          resolutions++;
          if (!available) throw new T3RuntimeUnavailable('state-missing', '/t3/service-state.json');
          return host.binary;
        },
        project: host.repository,
        projectId: 'project-id',
        ...host.mcp,
        stateDirectory: `${host.directory}/planner-state`,
      };
      const input = {
        issues: [],
        job: { kind: 'empty' as const },
        capacity: { concurrency: 1, admission: 1 },
      };
      await host.save({ planner: { proposal: { selected: [], deferred: [] } } });
      available = false;
      await expect(Effect.runPromise(t3Planner(config).propose(input))).rejects.toMatchObject({
        _tag: 'Unavailable',
      });
      expect(resolutions).toBe(1);
      expect(await plannerState(config.stateDirectory).read()).toMatchObject({
        phase: 'failed',
        retired: true,
        detail: 'T3 runtime unavailable (state-missing). No worker started.',
      });
      available = true;
      expect(await Effect.runPromise(t3Planner(config).propose(input))).toEqual({
        selected: [],
        deferred: [],
      });
      expect((await host.calls()).filter((call) => call.args[1] === 'start')).toHaveLength(1);
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);

it(
  'returns Unavailable when the planner exits before consuming large context',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    try {
      await writeFile(host.binary, '#!/bin/sh\nexit 1\n');
      const adapter = t3Planner({
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
        ...host.mcp,
        stateDirectory: `${host.directory}/planner-state`,
      });
      await expect(
        Effect.runPromise(
          adapter.propose({
            issues: [
              {
                metadata: {
                  number: 580,
                  url: 'https://github.com/rafaeltab/wallpaperdb/issues/580',
                  title: 'Preview',
                  open: true,
                  candidate: true,
                  labels: ['ready-for-agent'],
                  assignees: [],
                  projectStatus: null,
                  projectPriority: null,
                  projectSize: null,
                  commentCount: 1,
                  blockers: [],
                  parents: [],
                  pullRequests: [],
                },
                number: 580,
                url: 'https://github.com/rafaeltab/wallpaperdb/issues/580',
                title: 'Large context',
                body: 'x'.repeat(150000),
                author: 'rafaeltab',
                open: true,
                labels: ['ready-for-agent'],
                comments: [],
                parents: [],
                blockers: [],
                blockersReady: true,
                prerequisiteEvidence: '',
              },
            ],
            job: { kind: 'empty' },
            capacity: { concurrency: 1, admission: 1 },
          })
        )
      ).rejects.toMatchObject({ _tag: 'Unavailable' });
    } finally {
      await host.cleanup();
    }
  }
);

it(
  'bounds one outstanding advisory request across polling iterations and concurrent callers',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    const abort = new AbortController();
    try {
      await host.save({ planner: { status: 'running', proposal: { selected: [], deferred: [] } } });
      const adapter = t3Planner({
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
        ...host.mcp,
        stateDirectory: `${host.directory}/planner-state`,
      });
      const input = {
        issues: [],
        job: { kind: 'empty' as const },
        capacity: { concurrency: 1, admission: 1 },
      };
      const pending = Effect.runPromise(adapter.propose(input), { signal: abort.signal });
      await Promise.all([
        expect(pending).rejects.toBeDefined(),
        (async () => {
          try {
            await vi.waitFor(
              async () =>
                expect(
                  (await host.calls()).filter((call) => call.args[1] === 'show').length
                ).toBeGreaterThanOrEqual(2),
              { timeout: 5000, interval: 30 }
            );
            await expect(Effect.runPromise(adapter.propose(input))).rejects.toMatchObject({
              _tag: 'Unavailable',
              cause: expect.objectContaining({ message: 'Planner request already in progress' }),
            });
            expect((await host.calls()).filter((call) => call.args[1] === 'start')).toHaveLength(1);
          } finally {
            abort.abort();
          }
        })(),
      ]);
    } finally {
      abort.abort();
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);

it(
  'reserves one durable launch across competing planner adapters',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      await host.save({ planner: { lostStart: true } });
      const config = {
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
        ...host.mcp,
        stateDirectory: `${host.directory}/planner-state`,
      };
      const input = {
        issues: [],
        job: { kind: 'empty' as const },
        capacity: { concurrency: 1, admission: 1 },
      };
      const outcomes = await Promise.allSettled([
        Effect.runPromise(t3Planner(config).propose(input)),
        Effect.runPromise(t3Planner(config).propose(input)),
      ]);
      expect(outcomes.map((outcome) => outcome.status)).toEqual(['rejected', 'rejected']);
      expect((await host.calls()).filter((call) => call.args[1] === 'start')).toHaveLength(1);
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);

it.each(['{', JSON.stringify({ revision: 1, requestId: 'saved', input: '{}', deadline: 0 })])(
  'fails closed on corrupt durable planner state %s',
  drivenAdapterIntegrationTests,
  async (record) => {
    const host = await protocol();
    try {
      const directory = `${host.directory}/planner-state`;
      await mkdir(directory);
      await writeFile(`${host.directory}/calls.jsonl`, '');
      await writeFile(`${directory}/planner-0.json`, record);
      const adapter = t3Planner({
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
        ...host.mcp,
        stateDirectory: directory,
      });
      await expect(
        Effect.runPromise(
          adapter.propose({
            issues: [],
            job: { kind: 'empty' },
            capacity: { concurrency: 1, admission: 1 },
          })
        )
      ).rejects.toMatchObject({ _tag: 'Unavailable' });
      expect(await host.calls()).toEqual([]);
    } finally {
      await host.cleanup();
    }
  }
);

it(
  'retires a confirmed validation rejection and permits a fresh normal proposal',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      const config = {
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
        ...host.mcp,
        stateDirectory: `${host.directory}/planner-state`,
      };
      const input = {
        issues: [],
        job: { kind: 'empty' as const },
        capacity: { concurrency: 1, admission: 1 },
      };
      await host.save({ planner: { rejectStart: true } });
      await expect(Effect.runPromise(t3Planner(config).propose(input))).rejects.toMatchObject({
        _tag: 'Unavailable',
      });
      await host.save({ planner: { proposal: { selected: [], deferred: [] } } });
      expect(await Effect.runPromise(t3Planner(config).propose(input))).toEqual({
        selected: [],
        deferred: [],
      });
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);

it(
  'rejects an oversized prompt before launch intent and retains a useful terminal outcome',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      await writeFile(`${host.directory}/calls.jsonl`, '');
      await host.save({ planner: { proposal: { selected: [], deferred: [] } } });
      const config = {
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
        ...host.mcp,
        stateDirectory: `${host.directory}/planner-state`,
      };
      const input = {
        issues: [
          {
            metadata: {
              number: 580,
              url: 'https://github.com/rafaeltab/wallpaperdb/issues/580',
              title: 'Preview',
              open: true,
              candidate: true,
              labels: ['ready-for-agent'],
              assignees: [],
              projectStatus: null,
              projectPriority: null,
              projectSize: null,
              commentCount: 1,
              blockers: [],
              parents: [],
              pullRequests: [],
            },
            number: 580,
            url: 'https://github.com/rafaeltab/wallpaperdb/issues/580',
            title: 'x'.repeat(120001),
            body: 'Omitted body',
            author: 'rafaeltab',
            open: true,
            labels: ['ready-for-agent'],
            comments: [],
            parents: [],
            blockers: [],
            blockersReady: true,
            prerequisiteEvidence: '',
          },
        ],
        job: { kind: 'empty' as const },
        capacity: { concurrency: 1, admission: 1 },
      };
      await expect(Effect.runPromise(t3Planner(config).propose(input))).rejects.toMatchObject({
        _tag: 'Unavailable',
      });
      const { plannerState } = await import('../src/index.js');
      expect(await plannerState(config.stateDirectory).read()).toMatchObject({
        revision: 0,
        phase: 'failed',
        retired: true,
        detail: expect.stringContaining('maximum is 120000'),
      });
      expect((await host.calls()).filter((call) => call.args[1] === 'start')).toHaveLength(0);
      expect(await Effect.runPromise(t3Planner(config).propose({ ...input, issues: [] }))).toEqual({
        selected: [],
        deferred: [],
      });
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);

it(
  'reconciles late completion after the original deadline but retains active bound and uncertain unbound ownership',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      const { plannerState } = await import('../src/index.js');
      const config = {
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
        ...host.mcp,
        stateDirectory: `${host.directory}/planner-state`,
      };
      const journal = plannerState(config.stateDirectory);
      const input = {
        issues: [],
        job: { kind: 'empty' as const },
        capacity: { concurrency: 1, admission: 1 },
      };
      const requestId = 'legacy-bound';
      await writeFile(`${host.directory}/planner.json`, JSON.stringify({ requestId, input }));
      await journal.save({
        revision: 0,
        requestId,
        input: JSON.stringify(input),
        deadline: Date.now() - 100,
        run: { threadId: 'planner-thread', runId: 'planner-run' },
        phase: 'running',
      });
      await host.save({ planner: { status: 'running', proposal: { selected: [], deferred: [] } } });
      expect(await Effect.runPromise(t3Planner(config).ownership())).toMatchObject({
        requestId,
        deadline: expect.any(Number),
        run: { runId: 'planner-run' },
      });
      expect((await journal.read())?.retired).not.toBe(true);
      await host.save({
        planner: { status: 'completed', proposal: { selected: [], deferred: [] } },
      });
      expect(await Effect.runPromise(t3Planner(config).ownership())).toMatchObject({
        requestId,
        retired: true,
        phase: 'succeeded',
      });
      expect((await host.calls()).filter((call) => call.args[1] === 'start')).toHaveLength(0);
      expect(await Effect.runPromise(t3Planner(config).propose(input))).toEqual({
        selected: [],
        deferred: [],
      });
      expect((await host.calls()).filter((call) => call.args[1] === 'start')).toHaveLength(1);
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);

it(
  'replays the same retired bound proposal across the proposal-to-freshness crash gap without another launch',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      const { plannerState } = await import('../src/index.js');
      const config = {
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
        ...host.mcp,
        stateDirectory: `${host.directory}/planner-state`,
      };
      const input = {
        issues: [],
        job: { kind: 'empty' as const },
        capacity: { concurrency: 1, admission: 1 },
      };
      let handoffs = 0;
      const attempt = {
        requestId: 'same-attempt',
        deadline: Date.now() + 60000,
        prepared: Effect.sync(() => {
          handoffs++;
        }),
      };
      await host.save({ planner: { proposal: { selected: [], deferred: [] } } });
      expect(await Effect.runPromise(t3Planner(config).propose(input, attempt))).toEqual({
        selected: [],
        deferred: [],
      });
      const saved = await plannerState(config.stateDirectory).read();
      expect(saved).toMatchObject({
        requestId: attempt.requestId,
        deadline: attempt.deadline,
        retired: true,
        run: { threadId: 'planner-thread', runId: 'planner-run' },
      });
      expect(await Effect.runPromise(t3Planner(config).propose(input, attempt))).toEqual({
        selected: [],
        deferred: [],
      });
      expect(handoffs).toBe(2);
      expect((await host.calls()).filter((call) => call.args[1] === 'start')).toHaveLength(1);
      await expect(
        Effect.runPromise(t3Planner(config).propose({ ...input, paused: true }, attempt))
      ).resolves.toEqual({ kind: 'stale' });
      expect((await host.calls()).filter((call) => call.args[1] === 'start')).toHaveLength(1);
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);

it.each([
  { operation: 'reconcile', cancel: false },
  { operation: 'ownership', cancel: false },
  { operation: 'reconcile', cancel: true },
] as const)(
  'recovers the same attempt while background $operation is observing its retained run, cancel wait $cancel',
  drivenAdapterIntegrationTests,
  async ({ operation, cancel }) => {
    const host = await protocol(),
      previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    const abort = new AbortController(),
      requestAbort = new AbortController(),
      pending: Promise<unknown>[] = [];
    try {
      const { plannerState } = await import('../src/index.js');
      const config = {
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
        ...host.mcp,
        stateDirectory: `${host.directory}/planner-state`,
      };
      const input = {
        issues: [],
        job: { kind: 'empty' as const },
        capacity: { concurrency: 1, admission: 1 },
      };
      let handoffs = 0;
      const attempt = {
          requestId: 'resuming-same-attempt',
          deadline: Date.now() + 60000,
          prepared: Effect.sync(() => {
            handoffs++;
          }),
        },
        run = { threadId: 'planner-thread', runId: 'planner-run' },
        proposal = { selected: [], deferred: [] };
      await plannerState(config.stateDirectory).save({
        revision: 0,
        requestId: attempt.requestId,
        input: JSON.stringify(input),
        deadline: attempt.deadline,
        run,
        phase: 'running',
      });
      await writeFile(`${host.directory}/planner.json`, JSON.stringify({ ...attempt, input }));
      await host.save({
        holds: ['planner-observation'],
        planner: { status: 'completed', proposal },
      });
      const adapter = t3Planner(config);
      const background = Effect.runPromise(adapter[operation](), { signal: abort.signal }).then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      );
      pending.push(background);
      await vi.waitFor(
        async () =>
          expect(await readFile(`${host.directory}/held-planner-observation`, 'utf8')).toBe(
            'planner-observation'
          ),
        { timeout: 5000, interval: 20 }
      );
      let resumed = Effect.runPromise(adapter.propose(input, attempt), {
        signal: requestAbort.signal,
      }).then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      );
      pending.push(resumed);
      await vi.waitFor(() => expect(handoffs).toBe(1), { timeout: 2000, interval: 20 });
      expect(await Effect.runPromise(adapter.ownership(false, attempt.requestId))).toMatchObject({
        requestId: attempt.requestId,
        deadline: attempt.deadline,
        run,
      });
      if (cancel) {
        requestAbort.abort();
        expect(await resumed).toHaveProperty('error');
        // Cancellation releases only this caller. Background ownership remains intact.
        resumed = Effect.runPromise(adapter.propose(input, attempt), { signal: abort.signal }).then(
          (value) => ({ value }),
          (error: unknown) => ({ error })
        );
        pending.push(resumed);
      }
      await writeFile(`${host.directory}/release-planner-observation`, 'continue');
      expect(await resumed).toEqual({ value: proposal });
      expect(await background).not.toHaveProperty('error');
      expect(await plannerState(config.stateDirectory).read()).toMatchObject({
        requestId: attempt.requestId,
        deadline: attempt.deadline,
        run,
        retired: true,
        settled: true,
      });
      expect((await host.calls()).filter((call) => call.args[1] === 'start')).toHaveLength(0);
    } finally {
      requestAbort.abort();
      abort.abort();
      await writeFile(`${host.directory}/release-planner-observation`, 'cleanup');
      await Promise.allSettled(pending);
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);

it(
  'reattaches an exact bound attempt when only incidental job elapsed time advanced',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      const config = {
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
        ...host.mcp,
        stateDirectory: `${host.directory}/planner-state`,
      };
      const job = {
        kind: 'job' as const,
        intent: {
          id: 'parked',
          issue: 579,
          issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/579',
          base: 'a'.repeat(40),
          context: 'Existing scope',
          branch: 'factory/579',
          createdAt: 0,
          expectedStage: 'implementation' as const,
        },
        execution: { kind: 'absent' as const },
        elapsedMs: 100,
      };
      const input = { issues: [], job, jobs: [job], capacity: { concurrency: 1, admission: 1 } };
      const attempt = { requestId: 'same-attempt', deadline: Date.now() + 60000 };
      await host.save({ planner: { proposal: { selected: [], deferred: [] } } });
      await Effect.runPromise(t3Planner(config).propose(input, attempt));
      expect(
        await Effect.runPromise(
          t3Planner(config).propose(
            { ...input, job: { ...job, elapsedMs: 900 }, jobs: [{ ...job, elapsedMs: 900 }] },
            attempt
          )
        )
      ).toEqual({ selected: [], deferred: [] });
      expect((await host.calls()).filter((call) => call.args[1] === 'start')).toHaveLength(1);
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);

it(
  'sends metadata and retained owning scope over stdin without duplicate jobs',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      const makeIssue = (number: number, candidate: boolean) => ({
        number,
        url: `https://github.com/rafaeltab/wallpaperdb/issues/${number}`,
        title: `Full title ${number}: quotes " slash \\ newline\nUnicode café 🖼️`,
        body: 'PRIVATE_BODY_SENTINEL',
        author: 'rafaeltab',
        open: true,
        labels: ['ready-for-agent'],
        comments: [{ author: 'rafaeltab', body: 'PRIVATE_COMMENT_SENTINEL' }],
        blockers: number === 1 ? [2, 4, 5] : [],
        parents: [3],
        blockersReady: true,
        prerequisiteEvidence: 'PRIVATE_EVIDENCE_SENTINEL',
        prerequisite:
          number === 1
            ? {
                base: 'c'.repeat(40),
                prBase: 'factory/pr-10',
                evidence: 'PRIVATE_PREREQUISITE_EVIDENCE_SENTINEL',
              }
            : undefined,
        metadata: {
          number,
          url: `https://github.com/rafaeltab/wallpaperdb/issues/${number}`,
          title: `Issue ${number}`,
          open: true,
          candidate,
          labels: ['ready-for-agent'],
          assignees: ['rafaeltab', 'zero-two-rafaeltab'],
          projectStatus: candidate ? 'Planned' : null,
          projectPriority: candidate ? 'P1' : null,
          projectSize: candidate ? 'M' : null,
          commentCount: 7,
          parents: [3],
          blockers: [],
          pullRequests: [
            {
              number: 10,
              url: 'https://github.com/rafaeltab/wallpaperdb/pull/10',
              state: 'MERGED' as const,
            },
          ],
        },
      });
      const active = {
        kind: 'job' as const,
        intent: {
          id: 'active',
          issue: 9,
          issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/9',
          base: 'a'.repeat(40),
          context: 'PRIVATE_JOB_SENTINEL',
          branch: 'factory/9',
          createdAt: 0,
          expectedStage: 'implementation' as const,
        },
        execution: { kind: 'absent' as const },
        elapsedMs: 0,
        prerequisite: {
          url: 'https://github.com/rafaeltab/wallpaperdb/pull/9',
          commit: 'd'.repeat(40),
          base: 'factory/pr-10',
        },
      };
      const parked = {
        ...active,
        intent: { ...active.intent, id: 'parked', issue: 8 },
        delivery: {
          stage: 'implementation' as const,
          active: false,
          ready: false,
          landed: false,
          commit: 'b'.repeat(40),
        },
      };
      const cancelled = {
        ...parked,
        intent: { ...active.intent, id: 'cancelled', issue: 7 },
        delivery: { ...parked.delivery, activity: 'cancelled' as const },
      };
      const input = {
        issues: [makeIssue(1, true), makeIssue(2, true), makeIssue(3, false)],
        job: active,
        jobs: [active, parked, cancelled],
        capacity: { concurrency: 2, admission: 1 },
        availableCode: [{ issue: 2, pr: 20, commit: 'e'.repeat(40) }],
        publicationSources: [
          { issue: 2, pr: 20 },
          { issue: 4, pr: 40 },
        ],
      };
      await host.save({ planner: { proposal: { selected: [], deferred: [] } } });
      const config = {
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
        ...host.mcp,
        stateDirectory: `${host.directory}/planner-state`,
      };
      await Effect.runPromise(t3Planner(config).propose(input));
      const launch = (await host.calls()).find((call) => call.args[1] === 'start');
      expect(launch?.args[3]).toBe('-');
      const { prompt, requestId } = JSON.parse(
        await readFile(`${host.directory}/planner.json`, 'utf8')
      );
      expect(prompt).toContain(`# Candidate issues\n\n## open 1 - ${input.issues[0]?.title}`);
      expect(prompt).toContain('# Context issues\n\n## open 3 -');
      expect(prompt.match(/^## open 2 -/gm)).toHaveLength(1);
      expect(prompt).toContain('priority: P1\nsize: M');
      expect(prompt).toContain('status: none\npriority: none\nsize: none');
      expect(prompt).toContain('assignees: rafaeltab, zero-two-rafaeltab\nprs: 10 merged');
      expect(prompt).toContain(
        `comment count: 7\nblockers:\n- 2: available pr 20 head ${'e'.repeat(40)}\n- 4: accepted pr 40\n- 5\nverified base:`
      );
      expect(prompt).toContain('blockers: none');
      expect(prompt).toContain('# Running issues\n\n- #9: active\n- #8: parked');
      expect(prompt.match(/^- #9: active$/gm)).toHaveLength(1);
      expect(prompt).not.toContain('- #7:');
      expect(prompt).toContain('PRIVATE_JOB_SENTINEL');
      expect(prompt).toContain(
        `accepted prerequisite: https://github.com/rafaeltab/wallpaperdb/pull/9\naccepted commit: ${'d'.repeat(40)}\naccepted target: factory/pr-10`
      );
      expect(prompt).toContain(
        'stage: unknown\nactivity: unknown\nready: unknown\nlanded: unknown'
      );
      expect(prompt).not.toContain('join required');
      expect(prompt).not.toContain('blockers ready');
      expect(prompt).toContain(`verified base: ${'c'.repeat(40)}\npr target: factory/pr-10`);
      expect(prompt).toContain('fetch its full issue body and all trusted maintainer comments');
      for (const omitted of [
        'PRIVATE_BODY_SENTINEL',
        'PRIVATE_COMMENT_SENTINEL',
        'PRIVATE_EVIDENCE_SENTINEL',
        'PRIVATE_PREREQUISITE_EVIDENCE_SENTINEL',
        '"job":',
        '"jobs":',
        'deadline',
        'createdAt',
      ])
        expect(prompt).not.toContain(omitted);
      expect(
        await readFile(`${config.stateDirectory}/planner-message-${requestId}.txt`, 'utf8')
      ).toBe(prompt);
      const record = await (await import('../src/index.js'))
        .plannerState(config.stateDirectory)
        .read();
      expect((record?.deadline ?? 0) - Date.now()).toBeGreaterThan(590000);
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);

it(
  'keeps large planning workloads compact without losing owning scope or verified code',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      const retainedScope = `Approved scope for #1:\n${'Retain the approved interface and behavior.\n'.repeat(100)}Final approved constraint: no unrelated repairs.`;
      const progress = JSON.stringify(
        Array.from({ length: 200 }, (_, step) => ({
          run_id: 1000,
          step,
          status: 'completed',
          conclusion: 'success',
          name: `UNNECESSARY_CI_HISTORY_${step}`,
        }))
      );
      const jobs: Status[] = Array.from({ length: 40 }, (_, index) => {
        const issue = index + 1;
        return {
          kind: 'job',
          intent: {
            id: `owner-${issue}`,
            issue,
            issueUrl: `https://github.com/rafaeltab/wallpaperdb/issues/${issue}`,
            base: 'b'.repeat(40),
            context:
              issue === 1
                ? retainedScope
                : `Approved scope for #${issue}: preserve the accepted decision.\nDo not broaden it.`,
            branch: `factory/${issue}`,
            createdAt: 0,
            expectedStage: 'implementation',
          },
          execution: { kind: 'absent' },
          elapsedMs: 0,
          delivery: {
            stage: 'ci',
            active: index % 4 === 2,
            activity: index % 4 === 3 ? 'awaiting-answer' : undefined,
            question:
              index % 4 === 3
                ? { id: `q-${issue}`, text: `Retain decision #${issue}?` }
                : undefined,
            ready: index % 4 === 0,
            landed: index % 4 === 1,
            commit: 'a'.repeat(40),
            pr: {
              kind: 'found',
              url: `https://github.com/rafaeltab/wallpaperdb/pull/${issue + 100}`,
              commit: 'a'.repeat(40),
              base: 'main',
              ready: index % 4 === 0,
              landed: index % 4 === 1,
              ci: { failed: false, progress },
            },
          },
        };
      });
      const input: PlanningInput = {
        issues: Array.from({ length: 100 }, (_, index) => {
          const number = index + 1000;
          const metadata = {
            number,
            url: `https://github.com/rafaeltab/wallpaperdb/issues/${number}`,
            title: `Candidate issue ${number}`,
            open: true,
            candidate: true,
            labels: ['ready-for-agent'],
            assignees: [],
            projectStatus: 'Planned',
            projectPriority: null,
            projectSize: null,
            commentCount: 0,
            blockers: [],
            parents: [],
            pullRequests: [],
          };
          return {
            ...metadata,
            metadata,
            body: '',
            author: 'rafaeltab',
            comments: [],
            blockersReady: true,
            prerequisiteEvidence: '',
          };
        }),
        job: jobs[0],
        jobs,
        availableCode: [{ issue: 1, pr: 101, commit: 'a'.repeat(40) }],
        admissions: Array.from({ length: 40 }, (_, index) => index + 1),
        maximumSelections: 3,
        capacity: { concurrency: 3, admission: 10 },
      };
      await host.save({ planner: { proposal: { selected: [], deferred: [] } } });
      await expect(
        Effect.runPromise(
          t3Planner({
            binary: host.binary,
            project: host.repository,
            projectId: 'project-id',
            ...host.mcp,
            stateDirectory: `${host.directory}/planner-state`,
          }).propose(input)
        )
      ).resolves.toEqual({ selected: [], deferred: [] });
      const { prompt } = JSON.parse(await readFile(`${host.directory}/planner.json`, 'utf8'));
      expect(prompt.length).toBeLessThan(60_000);
      expect(prompt).not.toContain('UNNECESSARY_CI_HISTORY_');
      expect(prompt).not.toContain('"delivery":');
      expect(prompt).toContain(retainedScope);
      expect(prompt).toContain('## Owning issue 1\n');
      expect(prompt).toContain(`## Owning issue 1\n\nbase: ${'b'.repeat(40)}\nstage: ci\n`);
      expect(prompt.match(/^## Owning issue /gm)).toHaveLength(40);
      expect(prompt).toContain(
        'Approved scope for #40: preserve the accepted decision.\nDo not broaden it.'
      );
      expect(prompt).toContain('ready: yes\nlanded: no');
      expect(prompt).toContain('ready: no\nlanded: yes');
      expect(prompt).toContain('activity: awaiting-answer');
      expect(prompt).toContain('question: Retain decision #40?');
      expect(prompt).toContain('pr: https://github.com/rafaeltab/wallpaperdb/pull/101');
      expect(prompt).toContain(`head: ${'a'.repeat(40)}\npr target: main`);
      expect(prompt).toContain(`base: ${'b'.repeat(40)}`);
      expect(prompt).toContain(
        `"availableCode":[{"issue":1,"pr":101,"commit":"${'a'.repeat(40)}"}]`
      );
      expect(prompt).toContain('## open 1099 - Candidate issue 1099');
      expect(
        jobs[0].kind === 'job' &&
          jobs[0].delivery?.pr?.kind === 'found' &&
          jobs[0].delivery.pr.ci?.progress
      ).toBe(progress);
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);

it(
  'keeps changed automatic inputs bound until the prior exact run is conclusively retired',
  drivenAdapterIntegrationTests,
  async () => {
    const { vi } = await import('vitest');
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    const controller = new AbortController();
    let pending: Promise<unknown> | undefined;
    try {
      const configuration = {
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
        ...host.mcp,
        stateDirectory: `${host.directory}/planner-state`,
      };
      const input = {
        issues: [],
        job: { kind: 'empty' as const },
        capacity: { concurrency: 1, admission: 2 },
      };
      const attempt = { requestId: 'retained-automatic-request', automatic: true };
      const proposal = { selected: [], deferred: [] };
      await host.save({ planner: { status: 'running', proposal } });
      pending = Effect.runPromise(t3Planner(configuration).propose(input, attempt), {
        signal: controller.signal,
      }).catch(() => undefined);
      await vi.waitFor(
        async () => expect((await host.calls()).some((call) => call.args[1] === 'show')).toBe(true),
        { timeout: 5000, interval: 20 }
      );
      controller.abort();
      await pending;
      const reopened = t3Planner(configuration);
      const changed = { ...input, capacity: { concurrency: 1, admission: 3 } };
      await expect(Effect.runPromise(reopened.propose(changed, attempt))).rejects.toMatchObject({
        _tag: 'Unavailable',
      });
      const retained = await Effect.runPromise(reopened.ownership(false, attempt.requestId));
      expect(retained).toMatchObject({ run: { threadId: 'planner-thread', runId: 'planner-run' } });
      expect(retained?.retired).not.toBe(true);
      expect((await host.calls()).filter((call) => call.args[1] === 'start')).toHaveLength(1);
      await host.save({ planner: { status: 'completed', proposal } });
      expect(await Effect.runPromise(reopened.propose(changed, attempt))).toEqual({
        kind: 'stale',
      });
      expect(await Effect.runPromise(reopened.ownership(false, attempt.requestId))).toMatchObject({
        retired: true,
      });
      expect((await host.calls()).filter((call) => call.args[1] === 'start')).toHaveLength(1);
      expect(
        await Effect.runPromise(
          reopened.propose(changed, { ...attempt, requestId: 'fresh-automatic-request' })
        )
      ).toEqual(proposal);
      expect((await host.calls()).filter((call) => call.args[1] === 'start')).toHaveLength(2);
    } finally {
      controller.abort();
      await pending;
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);

it(
  'keeps busy locked on the same planner instance until an interrupted step settles',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    let enteredExecution!: () => void;
    const executionStarted = new Promise<void>((resolve) => {
      enteredExecution = resolve;
    });
    let releaseExecution: (() => void) | undefined;
    let firstCall = true;
    const controller = new AbortController();
    let firstAttempt: Promise<unknown> | undefined;
    try {
      await host.save({ planner: { proposal: { selected: [], deferred: [] } } });
      const adapter = t3Planner({
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
        ...host.mcp,
        stateDirectory: `${host.directory}/planner-state`,
        readExecution: async () => {
          if (firstCall) {
            firstCall = false;
            enteredExecution();
            await new Promise<void>((resolve) => {
              releaseExecution = resolve;
            });
          }
          return undefined;
        },
      });
      const input = {
        issues: [],
        job: { kind: 'empty' as const },
        capacity: { concurrency: 1 as const, admission: 1 as const },
      };
      let firstSettled = false;
      firstAttempt = Effect.runPromise(adapter.propose(input, { requestId: 'aborted-in-flight' }), {
        signal: controller.signal,
      })
        .catch(() => undefined)
        .finally(() => {
          firstSettled = true;
        });
      await executionStarted;
      controller.abort();
      await Promise.resolve();
      await Promise.resolve();
      expect(firstSettled).toBe(false);
      await expect(
        Effect.runPromise(adapter.propose(input, { requestId: 'concurrent-while-settling' }))
      ).rejects.toMatchObject({
        _tag: 'Unavailable',
        operation: 'planner-proposal',
        cause: expect.objectContaining({ message: 'Planner request already in progress' }),
      });
      releaseExecution?.();
      await firstAttempt;
      expect(firstSettled).toBe(true);
      expect(
        await Effect.runPromise(adapter.propose(input, { requestId: 'after-settle' }))
      ).toEqual({ selected: [], deferred: [] });
    } finally {
      releaseExecution?.();
      controller.abort();
      await firstAttempt;
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);
