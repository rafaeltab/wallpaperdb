import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { t3Execution, t3ExecutionConfiguration } from '../src/index.js';
import type { Intent } from '@wallpaperdb/factory-capabilities/job';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { requireFixture } from '@wallpaperdb/factory-test-fixtures';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures';
import { mainTip } from './fixtures/main-tip.js';
it(
  'preserves inherited effort, mode and permissions on a configured model launch',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      await host.save({ lost: false });
      const adapter = t3Execution({
        readMainTip: mainTip(host),
        ...host.mcp,
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
      });
      expect(
        await Effect.runPromise(
          adapter.launch({
            id: 'inherited',
            issue: 744,
            issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/744',
            base: host.base,
            context: '',
            branch: 'factory/inherited',
            createdAt: 100,
            expectedStage: 'implementation',
            execution: { model: 'gpt-6.2-sol', effort: null, mode: null, permissionLevel: null },
          })
        )
      ).toEqual({ kind: 'submitted', threadId: 'thread-live' });
      const launch = (await host.calls()).find((call) => call.args[1] === 't3_thread_launch');
      if (!launch) throw new Error('Missing structured launch');
      const request = JSON.parse(launch.args[2]);
      expect(request.modelSelection).toEqual({
        instanceId: 'codex',
        model: 'gpt-6.2-sol',
        options: [],
      });
      expect(request).not.toHaveProperty('runtimeMode');
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);
it(
  'resolves a supported requested model omitted from the default capability list',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      await host.save({
        executionCatalog: {
          runtimeMode: 'full-access',
          providers: [
            { providerInstanceId: 'codex', constraints: [], omittedModels: 1, models: [] },
          ],
        },
        executionSearchCatalog: {
          runtimeMode: 'full-access',
          providers: [
            {
              providerInstanceId: 'codex',
              constraints: [],
              models: [
                { id: 'gpt-6.2-sol', options: [{ id: 'reasoningEffort', values: ['high'] }] },
              ],
            },
          ],
        },
      });
      const adapter = t3ExecutionConfiguration({
        ...host.mcp,
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
      });
      expect(await Effect.runPromise(adapter.catalog({ model: 'gpt-6.2-sol' }))).toMatchObject({
        providers: [{ id: 'codex', models: [{ id: 'gpt-6.2-sol', efforts: ['high'] }] }],
      });
      expect(await Effect.runPromise(adapter.catalog({ model: 'not-a-model' }))).toMatchObject({
        providers: [{ id: 'codex', models: [] }],
      });
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);
it.each(['standard', 'fast'] as const)(
  'launches configured %s execution controls through structured T3 requests',
  drivenAdapterIntegrationTests,
  async (mode) => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      await host.save({ lost: false });
      const adapter = t3Execution({
        readMainTip: mainTip(host),
        ...host.mcp,
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
      });
      const intent: Intent = {
        id: 'configured',
        issue: 744,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/744',
        base: host.base,
        context: '',
        branch: 'factory/configured',
        createdAt: 100,
        expectedStage: 'implementation',
        execution: { model: 'gpt-6.2-sol', effort: 'high', mode, permissionLevel: 'auto' },
      };
      expect(await Effect.runPromise(adapter.launch(intent))).toEqual({
        kind: 'submitted',
        threadId: 'thread-live',
      });
      const request = (await host.calls()).find((call) => call.args[1] === 't3_thread_launch');
      expect(request).toBeDefined();
      expect(JSON.parse(requireFixture(request, 'request').args[2])).toMatchObject({
        modelSelection: {
          instanceId: 'codex',
          model: 'gpt-6.2-sol',
          options: [
            { id: 'reasoningEffort', value: 'high' },
            { id: 'serviceTier', value: mode === 'fast' ? 'priority' : 'default' },
          ],
        },
        runtimeMode: 'auto',
        workspaceStrategy: {
          type: 'worktree',
          baseRef: host.base,
          branch: 'factory/configured',
          startFromOrigin: false,
        },
      });
      expect(await Effect.runPromise(adapter.observe(intent))).toMatchObject({
        kind: 'found',
        model: 'gpt-6.2-sol',
        observedExecution: {
          model: 'gpt-6.2-sol',
          effort: 'high',
          serviceTier: mode === 'fast' ? 'priority' : 'default',
          permissionLevel: 'auto',
        },
      });
      await host.save({
        lost: false,
        complete: true,
        base: host.base,
        overrides: { status: 'completed' },
      });
      await Effect.runPromise(
        adapter.sendStage(intent, {
          stage: 'babysitting',
          index: 1,
          ordinal: 2,
          threadId: 'thread-live',
          commit: host.base,
          previousRunId: 'run-1',
        })
      );
      const delivery = (await host.calls()).find((call) => call.args[1] === 't3_thread_send');
      if (!delivery) throw new Error('Missing babysitting delivery');
      expect(JSON.parse(delivery.args[2]).message).toContain('Codex model gpt-6.2-sol');
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);
const claudeCatalog = {
  runtimeMode: 'full-access',
  providers: [
    { providerInstanceId: 'codex', constraints: ['Provider instance is disabled.'], models: [] },
    {
      providerInstanceId: 'claudeAgent',
      constraints: [],
      models: [
        {
          id: 'claude-opus-5-5',
          options: [
            { id: 'effort', values: ['low', 'high', 'ultrathink'] },
            { id: 'ultracode', values: [false, true] },
            { id: 'fastMode', values: [false, true] },
          ],
        },
        { id: 'claude-sonnet-5-5', options: [{ id: 'effort', values: ['high'] }] },
      ],
    },
  ],
};
it(
  'lists Claude choices in its own option vocabulary when Codex is unavailable',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      await host.save({ executionCatalog: claudeCatalog });
      const adapter = t3ExecutionConfiguration({
        ...host.mcp,
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
      });
      expect(await Effect.runPromise(adapter.catalog())).toEqual({
        providers: [
          {
            id: 'claudeAgent',
            models: [
              {
                id: 'claude-opus-5-5',
                efforts: ['low', 'high', 'ultrathink'],
                modes: ['standard', 'fast'],
                ultracode: true,
              },
              { id: 'claude-sonnet-5-5', efforts: ['high'], modes: [] },
            ],
            permissionLevels: ['approval-required', 'auto-accept-edits', 'auto', 'full-access'],
          },
        ],
      });
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);
it(
  'rejects saved settings whose provider is unavailable before launching',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      await host.save({ lost: false });
      const adapter = t3Execution({
        readMainTip: mainTip(host),
        ...host.mcp,
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
      });
      const result = await Effect.runPromise(
        adapter.launch({
          id: 'claude-unavailable',
          issue: 744,
          issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/744',
          base: host.base,
          context: '',
          branch: 'factory/claude-unavailable',
          createdAt: 100,
          expectedStage: 'implementation',
          execution: {
            provider: 'claudeAgent',
            model: 'claude-opus-5-5',
            effort: null,
            mode: null,
            permissionLevel: null,
          },
        })
      );
      expect(result).toEqual({ kind: 'uncertain' });
      expect((await host.calls()).some((call) => call.args[1] === 't3_thread_launch')).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);
it.each(['standard', 'fast'] as const)(
  'launches and observes %s Claude execution through T3',
  drivenAdapterIntegrationTests,
  async (mode) => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      await host.save({ lost: false, executionCatalog: claudeCatalog });
      const adapter = t3Execution({
        readMainTip: mainTip(host),
        ...host.mcp,
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
      });
      const intent: Intent = {
        id: 'claude',
        issue: 744,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/744',
        base: host.base,
        context: '',
        branch: 'factory/claude',
        createdAt: 100,
        expectedStage: 'implementation',
        execution: {
          provider: 'claudeAgent',
          model: 'claude-opus-5-5',
          effort: 'ultrathink',
          mode,
          ultracode: true,
          permissionLevel: 'auto',
        },
      };
      expect(await Effect.runPromise(adapter.launch(intent))).toEqual({
        kind: 'submitted',
        threadId: 'thread-live',
      });
      const request = (await host.calls()).find((call) => call.args[1] === 't3_thread_launch');
      expect(JSON.parse(requireFixture(request, 'request').args[2])).toMatchObject({
        modelSelection: {
          instanceId: 'claudeAgent',
          model: 'claude-opus-5-5',
          options: [
            { id: 'effort', value: 'ultrathink' },
            { id: 'fastMode', value: mode === 'fast' },
            { id: 'ultracode', value: true },
          ],
        },
        runtimeMode: 'auto',
      });
      expect(await Effect.runPromise(adapter.observe(intent))).toMatchObject({
        kind: 'found',
        model: 'claude-opus-5-5',
        observedExecution: {
          provider: 'claudeAgent',
          model: 'claude-opus-5-5',
          effort: 'ultrathink',
          serviceTier: null,
          fastMode: mode === 'fast',
          ultracode: true,
          permissionLevel: 'auto',
        },
      });
      await host.save({
        lost: false,
        complete: true,
        base: host.base,
        executionCatalog: claudeCatalog,
        overrides: { status: 'completed' },
      });
      await Effect.runPromise(
        adapter.sendStage(intent, {
          stage: 'babysitting',
          index: 1,
          ordinal: 2,
          threadId: 'thread-live',
          commit: host.base,
          previousRunId: 'run-1',
        })
      );
      const delivery = (await host.calls()).find((call) => call.args[1] === 't3_thread_send');
      if (!delivery) throw new Error('Missing babysitting delivery');
      expect(JSON.parse(delivery.args[2]).message).toContain(
        `Claude model claude-opus-5-5 on T3 provider instance claudeAgent. These factory execution settings override skill model defaults. Preserve them for independent reviews: target.options = {effort: 'ultrathink', fastMode: ${mode === 'fast'}, ultracode: true}.`
      );
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);
it.each(['claudeAgent', 'antigravity'] as const)(
  'does not bind a Codex thread to %s execution settings',
  drivenAdapterIntegrationTests,
  async (provider) => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      await host.save({ lost: false });
      const adapter = t3Execution({
        readMainTip: mainTip(host),
        ...host.mcp,
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
      });
      const execution = {
        model: 'gpt-6.2-sol',
        effort: null,
        mode: null,
        permissionLevel: null,
      } as const;
      const intent: Intent = {
        id: `codex-thread-${provider}`,
        issue: 744,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/744',
        base: host.base,
        context: '',
        branch: `factory/codex-thread-${provider}`,
        createdAt: 100,
        expectedStage: 'implementation',
        execution,
      };
      await Effect.runPromise(adapter.launch(intent));
      expect(await Effect.runPromise(adapter.observe(intent))).toMatchObject({ kind: 'found' });
      expect(
        await Effect.runPromise(
          adapter.observe({
            ...intent,
            execution: { ...execution, provider },
          })
        )
      ).toEqual({ kind: 'ambiguous' });
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);
it(
  'resolves a requested Claude model through the Claude provider search',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      await host.save({
        executionCatalog: {
          runtimeMode: 'full-access',
          providers: [
            {
              providerInstanceId: 'codex',
              constraints: [],
              models: [{ id: 'claude-legacy', options: [] }],
            },
            { providerInstanceId: 'claudeAgent', constraints: [], models: [] },
          ],
        },
        executionSearchCatalog: {
          runtimeMode: 'full-access',
          providers: [
            {
              providerInstanceId: 'claudeAgent',
              constraints: [],
              models: [{ id: 'claude-legacy', options: [{ id: 'effort', values: ['high'] }] }],
            },
          ],
        },
      });
      const adapter = t3ExecutionConfiguration({
        ...host.mcp,
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
      });
      expect(
        await Effect.runPromise(
          adapter.catalog({ provider: 'claudeAgent', model: 'claude-legacy' })
        )
      ).toEqual({
        providers: [
          {
            id: 'codex',
            models: [{ id: 'claude-legacy', efforts: [], modes: [] }],
            permissionLevels: ['approval-required', 'auto-accept-edits', 'auto', 'full-access'],
          },
          {
            id: 'claudeAgent',
            models: [{ id: 'claude-legacy', efforts: ['high'], modes: [] }],
            permissionLevels: ['approval-required', 'auto-accept-edits', 'auto', 'full-access'],
          },
        ],
      });
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);
const antigravityCatalog = {
  runtimeMode: 'full-access',
  providers: [
    { providerInstanceId: 'codex', constraints: ['Provider instance is disabled.'], models: [] },
    {
      providerInstanceId: 'antigravity',
      constraints: [],
      runtimeModes: ['approval-required', 'auto-accept-edits', 'full-access'],
      models: [
        {
          id: 'gemini-4-neon',
          options: [
            { id: 'thought_level', values: ['low', 'medium', 'high', 'xhigh'] },
            // Verify non-Claude providers never expose ultracode even if present in raw options.
            { id: 'ultracode', values: [false, true] },
          ],
        },
        { id: 'gemini-pro-orchestrator-neon' },
      ],
    },
  ],
};
it(
  'lists Antigravity choices in its own thought_level vocabulary when Codex is unavailable',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      await host.save({ executionCatalog: antigravityCatalog });
      const adapter = t3ExecutionConfiguration({
        ...host.mcp,
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
      });
      expect(await Effect.runPromise(adapter.catalog())).toEqual({
        providers: [
          {
            id: 'antigravity',
            models: [
              {
                id: 'gemini-4-neon',
                efforts: ['low', 'medium', 'high', 'xhigh'],
                modes: [],
              },
              { id: 'gemini-pro-orchestrator-neon', efforts: [], modes: [] },
            ],
            permissionLevels: ['approval-required', 'auto-accept-edits', 'full-access'],
          },
        ],
      });
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);
it.each(['xhigh', null] as const)(
  'launches and observes Antigravity execution through T3 with effort %s',
  drivenAdapterIntegrationTests,
  async (effort) => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      await host.save({ lost: false, executionCatalog: antigravityCatalog });
      const adapter = t3Execution({
        readMainTip: mainTip(host),
        ...host.mcp,
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
      });
      const intent: Intent = {
        id: 'antigravity',
        issue: 744,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/744',
        base: host.base,
        context: '',
        branch: 'factory/antigravity',
        createdAt: 100,
        expectedStage: 'implementation',
        execution: {
          provider: 'antigravity',
          model: 'gemini-4-neon',
          effort,
          mode: null,
          permissionLevel: 'full-access',
        },
      };
      expect(await Effect.runPromise(adapter.launch(intent))).toEqual({
        kind: 'submitted',
        threadId: 'thread-live',
      });
      const request = (await host.calls()).find((call) => call.args[1] === 't3_thread_launch');
      expect(JSON.parse(requireFixture(request, 'request').args[2])).toMatchObject({
        modelSelection: {
          instanceId: 'antigravity',
          model: 'gemini-4-neon',
          options: effort === null ? [] : [{ id: 'thought_level', value: effort }],
        },
        runtimeMode: 'full-access',
      });
      const observed = await Effect.runPromise(adapter.observe(intent));
      expect(observed).toMatchObject({ kind: 'found', model: 'gemini-4-neon' });
      if (observed.kind !== 'found') throw new Error('Expected found observation');
      expect(observed.observedExecution).toEqual({
        provider: 'antigravity',
        model: 'gemini-4-neon',
        effort,
        serviceTier: null,
        permissionLevel: 'full-access',
      });
      await host.save({
        lost: false,
        complete: true,
        base: host.base,
        executionCatalog: antigravityCatalog,
        overrides: { status: 'completed' },
      });
      await Effect.runPromise(
        adapter.sendStage(intent, {
          stage: 'babysitting',
          index: 1,
          ordinal: 2,
          threadId: 'thread-live',
          commit: host.base,
          previousRunId: 'run-1',
        })
      );
      const delivery = (await host.calls()).find((call) => call.args[1] === 't3_thread_send');
      if (!delivery) throw new Error('Missing babysitting delivery');
      expect(JSON.parse(delivery.args[2]).message).toContain(
        `Antigravity model gemini-4-neon on T3 provider instance antigravity. These factory execution settings override skill model defaults. Preserve them for independent reviews: target.options = {${effort === null ? '' : `thought_level: '${effort}'`}}.`
      );
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);
it(
  'resolves a requested Antigravity model through the Antigravity provider search',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      await host.save({
        executionCatalog: {
          runtimeMode: 'full-access',
          providers: [
            {
              providerInstanceId: 'codex',
              constraints: [],
              models: [{ id: 'gemini-custom', options: [] }],
            },
            {
              providerInstanceId: 'antigravity',
              constraints: [],
              runtimeModes: ['approval-required', 'auto-accept-edits', 'full-access'],
              models: [],
            },
          ],
        },
        executionSearchCatalog: {
          runtimeMode: 'full-access',
          providers: [
            {
              providerInstanceId: 'antigravity',
              constraints: [],
              runtimeModes: ['approval-required', 'auto-accept-edits', 'full-access'],
              models: [
                { id: 'gemini-custom', options: [{ id: 'thought_level', values: ['high'] }] },
              ],
            },
          ],
        },
      });
      const adapter = t3ExecutionConfiguration({
        ...host.mcp,
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
      });
      expect(
        await Effect.runPromise(
          adapter.catalog({ provider: 'antigravity', model: 'gemini-custom' })
        )
      ).toEqual({
        providers: [
          {
            id: 'codex',
            models: [{ id: 'gemini-custom', efforts: [], modes: [] }],
            permissionLevels: ['approval-required', 'auto-accept-edits', 'auto', 'full-access'],
          },
          {
            id: 'antigravity',
            models: [{ id: 'gemini-custom', efforts: ['high'], modes: [] }],
            permissionLevels: ['approval-required', 'auto-accept-edits', 'full-access'],
          },
        ],
      });
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);
it(
  'derives effort, speed and permission choices from the configured installation and its permission ceiling',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      await host.save({
        executionCatalog: {
          runtimeMode: 'auto',
          providers: [
            {
              providerInstanceId: 'codex',
              constraints: [],
              runtimeModes: ['approval-required', 'auto', 'full-access'],
              models: [
                {
                  id: 'custom-model',
                  options: [
                    { id: 'reasoningEffort', values: ['medium'] },
                    { id: 'serviceTier', values: ['default'] },
                  ],
                },
              ],
            },
          ],
        },
      });
      const adapter = t3ExecutionConfiguration({
        ...host.mcp,
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
      });
      expect(await Effect.runPromise(adapter.catalog())).toEqual({
        providers: [
          {
            id: 'codex',
            models: [{ id: 'custom-model', efforts: ['medium'], modes: ['standard'] }],
            permissionLevels: ['approval-required', 'auto'],
          },
        ],
      });
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);
it(
  'returns the confirmed owning thread from a successful launch',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      await host.save({ lost: false });
      const adapter = t3Execution({
        readMainTip: mainTip(host),
        ...host.mcp,
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
      });
      expect(
        await Effect.runPromise(
          adapter.launch({
            id: 'known-launch',
            issue: 576,
            issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/576',
            base: host.base,
            context: 'Only this issue',
            branch: 'factory/known-launch',
            createdAt: 100,
            expectedStage: 'implementation',
          })
        )
      ).toEqual({ kind: 'submitted', threadId: 'thread-live' });
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);
it(
  'reconciles a lost launch using real isolated Git binding and rejects contradictory observations',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      const adapter = t3Execution({
        readMainTip: mainTip(host),
        ...host.mcp,
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
      });
      const intent: Intent = {
        id: 'job-1',
        issueTitle: 'Implement a factory worker',
        issue: 576,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/576',
        base: host.base,
        context: 'Read only',
        prerequisiteEvidence: `Verified prerequisite issue 573, PR 591, reviewed and CI-passing commit ${host.base}`,
        branch: 'factory/job-1',
        createdAt: 100,
        expectedStage: 'implementation',
      };
      expect(await Effect.runPromise(adapter.observe(intent))).toEqual({ kind: 'absent' });
      expect(await Effect.runPromise(adapter.launch(intent))).toEqual({ kind: 'uncertain' });
      const starts = (await host.calls()).filter(
        (call) => call.args[1] === 'start' && call.args.includes('--worktree')
      );
      expect(starts).toHaveLength(1);
      expect(starts[0].args[starts[0].args.indexOf('--title') + 1]).toBe(
        'Factory #576: Implement a factory worker [factory:job-1]'
      );
      expect(starts[0].args[3]).toContain(
        `Read only\nVerified prerequisite evidence: ${intent.prerequisiteEvidence}\n`
      );
      expect(await Effect.runPromise(adapter.observe(intent))).toMatchObject({
        kind: 'found',
        threadId: 'thread-live',
        model: 'gpt-6.1-sol',
        branch: 'factory/job-1',
        worktree: `${host.directory}/worker`,
      });
      await host.save({ overrides: { title: 'Renamed worker [factory:job-1]' } });
      expect(await Effect.runPromise(adapter.observe(intent))).toMatchObject({ kind: 'found' });
      await host.save({ overrides: { title: 'Factory job-1' } });
      expect(await Effect.runPromise(adapter.observe(intent))).toMatchObject({ kind: 'found' });
      await host.save({ overrides: { title: 'Factory #576 [factory:another-job]' } });
      expect(await Effect.runPromise(adapter.observe(intent))).toEqual({ kind: 'ambiguous' });
      await host.save({ duplicate: true });
      expect(await Effect.runPromise(adapter.observe(intent))).toEqual({ kind: 'ambiguous' });
      expect(
        await Effect.runPromise(
          adapter.observe(intent, {
            index: 0,
            stage: 'implementation',
            threadId: 'thread-live',
            commit: intent.base,
            previousRunId: null,
          })
        )
      ).toMatchObject({ kind: 'found', threadId: 'thread-live' });
      for (const overrides of [
        { model: 'wrong' },
        { projectId: 'wrong' },
        { branch: 'wrong' },
        { worktreePath: host.repository },
      ]) {
        await host.save({ overrides });
        expect(await Effect.runPromise(adapter.observe(intent))).toEqual({ kind: 'ambiguous' });
      }
      await host.save({ overrides: { branch: 'wrong', status: 'completed' } });
      expect(
        await Effect.runPromise(
          adapter.observe(intent, {
            index: 0,
            stage: 'implementation',
            threadId: 'thread-live',
            commit: intent.base,
            previousRunId: null,
          })
        )
      ).toMatchObject({ kind: 'unverified', threadId: 'thread-live', status: 'completed' });
      await host.save({
        overrides: { worktreePath: `${host.directory}/missing-checkout`, status: 'completed' },
      });
      expect(
        await Effect.runPromise(
          adapter.observe(intent, {
            index: 0,
            stage: 'implementation',
            threadId: 'thread-live',
            commit: intent.base,
            previousRunId: null,
          })
        )
      ).toEqual({
        kind: 'unverified',
        threadId: 'thread-live',
        status: 'completed',
        run: { id: 'run-1', ordinal: 1 },
      });
      for (const overrides of [{ threadId: 'another-worker' }, { projectId: 'wrong' }]) {
        await host.save({ overrides });
        expect(
          await Effect.runPromise(
            adapter.observe(intent, {
              index: 0,
              stage: 'implementation',
              threadId: 'thread-live',
              commit: intent.base,
              previousRunId: null,
            })
          )
        ).toEqual({ kind: 'ambiguous' });
      }
      await host.save({ malformed: true });
      await expect(Effect.runPromise(adapter.observe(intent))).rejects.toMatchObject({
        _tag: 'Unavailable',
      });
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);
it(
  'accepts only the new completed run after resuming the implementation stage',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      const adapter = t3Execution({
        readMainTip: mainTip(host),
        ...host.mcp,
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
      });
      const intent: Intent = {
        id: 'resume',
        issue: 579,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/579',
        base: host.base,
        context: 'Only 579',
        branch: 'factory/resume',
        createdAt: 100,
        expectedStage: 'implementation',
      };
      await Effect.runPromise(adapter.launch(intent));
      await host.save({ complete: true, base: host.base, overrides: { status: 'completed' } });
      const request = {
        stage: 'implementation' as const,
        index: 1,
        ordinal: 2,
        threadId: 'thread-live',
        commit: host.base,
        previousRunId: 'run-1',
        resume: true,
      };
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toBeNull();
      await Effect.runPromise(adapter.sendStage(intent, request));
      expect(await Effect.runPromise(adapter.inspectStage(intent, request))).toMatchObject({
        accepted: true,
        ordinal: 2,
        runId: 'run-2',
        commit: host.base,
      });
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);
it(
  'translates the current owning run start and defers when the run is missing',
  drivenAdapterIntegrationTests,
  async () => {
    const host = await protocol();
    const previous = process.env.FACTORY_FIXTURE;
    process.env.FACTORY_FIXTURE = host.configFile;
    try {
      const adapter = t3Execution({
        readMainTip: mainTip(host),
        ...host.mcp,
        binary: host.binary,
        project: host.repository,
        projectId: 'project-id',
      });
      const intent: Intent = {
        id: 'timing',
        issue: 721,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/721',
        base: host.base,
        context: '',
        branch: 'factory/timing',
        createdAt: 100,
        expectedStage: 'implementation',
      };
      await host.save({ lost: false });
      await Effect.runPromise(adapter.launch(intent));
      await host.save({
        overrides: { status: 'running', latestRunId: 'current-run', runCount: 2 },
        recentRuns: [
          { runId: 'current-run', ordinal: 2, startedAt: '2026-11-19T13:00:00Z' },
          { runId: 'old-run', ordinal: 1, startedAt: '2026-11-19T12:00:00Z' },
        ],
      });
      expect(await Effect.runPromise(adapter.observe(intent))).toMatchObject({
        kind: 'found',
        run: { id: 'current-run', ordinal: 2, startedAt: Date.parse('2026-11-19T13:00:00Z') },
      });
      await host.save({
        overrides: { status: 'running', latestRunId: 'current-run', runCount: 2 },
        recentRuns: [{ runId: 'old-run', ordinal: 1, startedAt: '2026-11-19T12:00:00Z' }],
      });
      expect(await Effect.runPromise(adapter.observe(intent))).toMatchObject({
        kind: 'unverified',
        threadId: 'thread-live',
        ownershipVerified: true,
      });
    } finally {
      if (previous === undefined) delete process.env.FACTORY_FIXTURE;
      else process.env.FACTORY_FIXTURE = previous;
      await host.cleanup();
    }
  }
);
