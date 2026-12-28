import { afterAll, beforeAll, describe } from 'vitest';
import {
  catalogueBackfillOrdersContract,
  storedBackfillOrdersContract,
} from './dsl/contracts/backfill-orders-contract.js';
import { everyBackfillOrder } from './dsl/domain/arrival-orders.js';
import { gatewayDsl } from './dsl/index.js';
import { capabilityTests, drivenAdapterIntegrationTests } from './tags.js';

describe('The three backfills of a Wallpaper (in-process driver)', capabilityTests, () => {
  catalogueBackfillOrdersContract(() => gatewayDsl.catalogue.inProcess());
});

describe(
  'The three backfills of a Wallpaper (OpenSearch adapter, controlled server)',
  drivenAdapterIntegrationTests,
  () => {
    const store = gatewayDsl.openSearch.controlled();
    beforeAll(() => store.connect(), gatewayDsl.openSearch.setupTimeout);
    afterAll(() => store.disconnect());

    storedBackfillOrdersContract(store, everyBackfillOrder);
  }
);
