import { controlledStore } from './fixtures/store.js';
import { storeContract } from './fixtures/store-contract.js';
import { describe } from 'vitest';
import { drivenAdapterUnitTests } from './helpers/tags.js';
describe('Controlled job store contract', drivenAdapterUnitTests, () => {
  storeContract('controlled store', async () => {
    const store = controlledStore();
    return { store, reopen: () => store, close: async () => {} };
  });
});
