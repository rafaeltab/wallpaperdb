import { describe } from 'vitest';
import { erasureStoreContract } from './contracts/erasure-store.js';
import { controlledErasures } from './helpers/erasures.js';
import { drivenAdapterUnitTests } from './helpers/tags.js';

describe('controlled ErasureStore contract', drivenAdapterUnitTests, () => {
  erasureStoreContract(controlledErasures);
});
