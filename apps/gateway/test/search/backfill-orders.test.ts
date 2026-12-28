import { afterAll, beforeAll, describe } from 'vitest';
import {
  catalogueBackfillOrdersContract,
  storedBackfillOrdersContract,
} from '../dsl/contracts/backfill-orders-contract.js';
import { everyBackfillPosition } from '../dsl/domain/arrival-orders.js';
import { gatewayDsl } from '../dsl/index.js';
import { drivenAdapterIntegrationTests } from '../tags.js';

describe('The three backfills of a Wallpaper', drivenAdapterIntegrationTests, () => {
  const store = gatewayDsl.openSearch.live();
  const catalogue = gatewayDsl.catalogue.withOpenSearch(store);
  beforeAll(() => catalogue.driver.connect(), gatewayDsl.openSearch.setupTimeout);
  afterAll(() => catalogue.close());

  describe('stored facts', () => {
    storedBackfillOrdersContract(store, everyBackfillPosition);
  });

  describe('Catalogue visibility', () => {
    catalogueBackfillOrdersContract(async () => catalogue.scoped(), everyBackfillPosition);
  });
});
