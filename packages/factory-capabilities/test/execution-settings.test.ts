import { expect, it } from 'vitest';
import {
  supportsExecutionSettings,
  type ExecutionCatalog,
  type ExecutionSettings,
} from '../src/capabilities/job/index.js';
import { functionalDetailTests } from './helpers/tags.js';

const catalog: ExecutionCatalog = {
  providers: [
    {
      id: 'codex',
      models: [{ id: 'gpt-6.1-sol', efforts: ['high'], modes: ['standard'] }],
      permissionLevels: ['auto'],
    },
    {
      id: 'claudeAgent',
      models: [
        { id: 'claude-opus-5-5', efforts: ['max'], modes: ['fast'], ultracode: true },
        { id: 'claude-haiku-5-5', efforts: [], modes: [] },
      ],
      permissionLevels: ['full-access'],
    },
    {
      id: 'antigravity',
      models: [
        { id: 'gemini-4-neon', efforts: ['low', 'medium', 'high', 'xhigh'], modes: [] },
        { id: 'gemini-pro-orchestrator-neon', efforts: [], modes: [] },
      ],
      permissionLevels: ['approval-required', 'auto-accept-edits', 'full-access'],
    },
  ],
};
const inherited = { effort: null, mode: null, permissionLevel: null } as const;

it.each<[string, ExecutionSettings, boolean]>([
  ['a legacy record as Codex', { model: 'gpt-6.1-sol', ...inherited }, true],
  [
    'a Codex model under Claude',
    { provider: 'claudeAgent', model: 'gpt-6.1-sol', ...inherited },
    false,
  ],
  ['a Claude model under Codex', { model: 'claude-opus-5-5', ...inherited }, false],
  [
    'Claude choices from its own catalog',
    {
      provider: 'claudeAgent',
      model: 'claude-opus-5-5',
      effort: 'max',
      mode: 'fast',
      ultracode: true,
      permissionLevel: 'full-access',
    },
    true,
  ],
  [
    'Antigravity choices from its own catalog',
    {
      provider: 'antigravity',
      model: 'gemini-4-neon',
      effort: 'xhigh',
      mode: null,
      permissionLevel: 'auto-accept-edits',
    },
    true,
  ],
  [
    'an Antigravity model without effort options using inherited effort',
    {
      provider: 'antigravity',
      model: 'gemini-pro-orchestrator-neon',
      ...inherited,
    },
    true,
  ],
  [
    'execution mode on Antigravity',
    {
      provider: 'antigravity',
      model: 'gemini-4-neon',
      effort: 'high',
      mode: 'fast',
      permissionLevel: 'full-access',
    },
    false,
  ],
  [
    'ultracode on Antigravity',
    {
      provider: 'antigravity',
      model: 'gemini-4-neon',
      ...inherited,
      ultracode: true,
    },
    false,
  ],
  [
    'an unsupported permission level on Antigravity',
    {
      provider: 'antigravity',
      model: 'gemini-4-neon',
      ...inherited,
      permissionLevel: 'auto',
    },
    false,
  ],
  [
    'ultracode on a model without it',
    { provider: 'claudeAgent', model: 'claude-haiku-5-5', ...inherited, ultracode: false },
    false,
  ],
  [
    'a permission level offered only by another provider',
    { provider: 'claudeAgent', model: 'claude-opus-5-5', ...inherited, permissionLevel: 'auto' },
    false,
  ],
])('validates %s', functionalDetailTests, (_name, settings, supported) => {
  expect(supportsExecutionSettings(catalog, settings)).toBe(supported);
});

it('rejects a provider that the installation does not offer', functionalDetailTests, () => {
  expect(
    supportsExecutionSettings(
      { providers: [catalog.providers[0]] },
      { provider: 'claudeAgent', model: 'claude-opus-5-5', ...inherited }
    )
  ).toBe(false);
});
