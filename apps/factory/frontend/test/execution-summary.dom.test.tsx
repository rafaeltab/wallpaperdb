import { cleanup, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, expect, it } from 'vitest';
import { ExecutionSummary } from '../src/canvas/execution-controls.js';
import { componentTests } from '../../test/helpers/tags.js';

const inheritedSettings = {
  model: 'captured-model',
  effort: null,
  mode: null,
  permissionLevel: null,
};
const providerExecution = {
  model: 'observed-model',
  permissionLevel: 'provider-permission',
};

afterEach(cleanup);

it(
  'distinguishes missing execution details from a captured request for inherited settings',
  componentTests,
  () => {
    const view = render(<ExecutionSummary settings={undefined} />);
    expect(
      screen.getByText(
        'Captured provider: Unknown. Model: Unknown. Effort: Unknown. Mode: Unknown. Permission level: Unknown.'
      )
    ).toBeDefined();
    expect(
      screen.getByText(
        'Observed provider: Unknown. Model: Unknown. Effort: Unknown. Mode: Unknown. Permission level: Unknown.'
      )
    ).toBeDefined();

    view.rerender(<ExecutionSummary settings={inheritedSettings} observedModel="legacy-model" />);
    expect(
      screen.getByText(
        'Captured provider: Codex. Model: captured-model. Effort: Inherited/default. Mode: Inherited/default. Permission level: Inherited/default.'
      )
    ).toBeDefined();
    expect(
      screen.getByText(
        'Observed provider: Unknown. Model: legacy-model. Effort: Unknown. Mode: Unknown. Permission level: Unknown.'
      )
    ).toBeDefined();
  }
);

it.each([
  { serviceTier: 'priority', effort: 'high', modeLabel: 'Fast', effortLabel: 'high' },
  { serviceTier: 'default', effort: 'low', modeLabel: 'Standard', effortLabel: 'low' },
  { serviceTier: 'economy', effort: 'medium', modeLabel: 'economy', effortLabel: 'medium' },
  // A retained null fast-mode switch does not hide a reported service tier.
  {
    serviceTier: 'default',
    fastMode: null,
    effort: 'low',
    modeLabel: 'Standard',
    effortLabel: 'low',
  },
  {
    serviceTier: null,
    effort: null,
    modeLabel: 'Inherited/default (effective value unknown)',
    effortLabel: 'Inherited/default (effective value unknown)',
  },
])(
  'shows reported execution settings separately from the captured request ($serviceTier)',
  componentTests,
  ({ serviceTier, effort, modeLabel, effortLabel, ...switches }) => {
    const settings: ComponentProps<typeof ExecutionSummary>['settings'] = {
      model: 'captured-model',
      effort: 'low',
      mode: 'fast',
      permissionLevel: 'approval-required',
    };
    render(
      <ExecutionSummary
        settings={settings}
        observedModel="legacy-model"
        observed={{ ...providerExecution, ...switches, serviceTier, effort }}
      />
    );
    expect(
      screen.getByText(
        'Captured provider: Codex. Model: captured-model. Effort: low. Mode: fast. Permission level: Approval required.'
      )
    ).toBeDefined();
    expect(
      screen.getByText(
        `Observed provider: Codex. Model: observed-model. Effort: ${effortLabel}. Mode: ${modeLabel}. Permission level: provider-permission.`
      )
    ).toBeDefined();
  }
);

it(
  'shows Claude fast mode and ultracode for captured and reported execution',
  componentTests,
  () => {
    render(
      <ExecutionSummary
        settings={{
          provider: 'claudeAgent',
          model: 'claude-opus-5-5',
          effort: 'max',
          mode: 'fast',
          ultracode: true,
          permissionLevel: 'auto',
        }}
        observed={{
          provider: 'claudeAgent',
          model: 'claude-opus-5-5',
          effort: 'max',
          serviceTier: null,
          fastMode: false,
          ultracode: null,
          permissionLevel: 'auto',
        }}
      />
    );
    expect(
      screen.getByText(
        'Captured provider: Claude. Model: claude-opus-5-5. Effort: max. Mode: fast. Ultracode: On. Permission level: Automatic within sandbox.'
      )
    ).toBeDefined();
    expect(
      screen.getByText(
        'Observed provider: Claude. Model: claude-opus-5-5. Effort: max. Mode: Standard. Ultracode: Inherited/default (effective value unknown). Permission level: auto.'
      )
    ).toBeDefined();
  }
);

it('shows Antigravity captured and reported execution without ultracode', componentTests, () => {
  render(
    <ExecutionSummary
      settings={{
        provider: 'antigravity',
        model: 'gemini-4-neon',
        effort: 'xhigh',
        mode: null,
        permissionLevel: 'full-access',
      }}
      observed={{
        provider: 'antigravity',
        model: 'gemini-4-neon',
        effort: 'xhigh',
        serviceTier: null,
        permissionLevel: 'full-access',
      }}
    />
  );
  expect(
    screen.getByText(
      'Captured provider: Antigravity. Model: gemini-4-neon. Effort: xhigh. Mode: Inherited/default. Permission level: Full access without approvals.'
    )
  ).toBeDefined();
  expect(
    screen.getByText(
      'Observed provider: Antigravity. Model: gemini-4-neon. Effort: xhigh. Mode: Inherited/default (effective value unknown). Permission level: full-access.'
    )
  ).toBeDefined();
});
