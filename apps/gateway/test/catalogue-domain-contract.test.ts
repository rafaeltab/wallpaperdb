import { describe } from 'vitest';
import { catalogueDomainContract } from './dsl/contracts/catalogue-domain-contract.js';
import { gatewayDsl } from './dsl/index.js';
import { capabilityTests, drivingAdapterUnitTests } from './tags.js';

describe('Catalogue domain contract (in-process driver)', capabilityTests, () => {
  catalogueDomainContract(() => gatewayDsl.catalogue.inProcess());
});

describe('Catalogue domain contract (GraphQL/HTTP driver)', drivingAdapterUnitTests, () => {
  catalogueDomainContract(() => gatewayDsl.catalogue.overGraphql());
});
