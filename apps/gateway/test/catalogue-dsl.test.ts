import { describe, expect, it } from 'vitest';
import { gatewayDsl } from './dsl/index.js';
import { functionalDetailTests } from './tags.js';

describe('CatalogueDomainDsl write outcome assertions', functionalDetailTests, () => {
  it('explains why Completed and Ignored cannot be asserted on an Acknowledged write', async () => {
    const dsl = await gatewayDsl.catalogue.inProcess();
    const acknowledged = { _tag: 'Acknowledged' } as const;

    dsl.expectAcknowledged(acknowledged);
    expect(() => dsl.expectCompleted(acknowledged)).toThrow(
      /real stack only observes broker acknowledgement/
    );
    expect(() => dsl.expectIgnored(acknowledged)).toThrow(
      /real stack only observes broker acknowledgement/
    );
  });

  it('accepts matching projection outcomes and rejects mismatched ones', async () => {
    const dsl = await gatewayDsl.catalogue.inProcess();
    const completed = { _tag: 'Ok', outcome: { _tag: 'Completed' } } as const;
    const ignored = { _tag: 'Ok', outcome: { _tag: 'Ignored' } } as const;

    dsl.expectCompleted(completed);
    dsl.expectIgnored(ignored);
    expect(() => dsl.expectCompleted(ignored)).toThrow();
    expect(() => dsl.expectIgnored(completed)).toThrow();
  });
});
