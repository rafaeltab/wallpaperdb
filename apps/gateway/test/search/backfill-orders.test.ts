import { describe } from 'vitest';
import { storedBackfillOrdersContract } from '../dsl/contracts/backfill-orders-contract.js';
import { everyBackfillPosition } from '../dsl/domain/arrival-orders.js';
import { gatewayDsl } from '../dsl/index.js';
import { drivenAdapterIntegrationTests } from '../tags.js';

describe('The three backfills of a Wallpaper', drivenAdapterIntegrationTests, () => {
  storedBackfillOrdersContract(gatewayDsl.openSearch.live(), everyBackfillPosition);
});
