import { describe } from 'vitest';
import { profileStoreContract } from './contracts/profile-store.js';
import { controlledProfiles } from './helpers/profiles.js';
import { drivenAdapterUnitTests } from './helpers/tags.js';

describe('controlled ProfileStore contract', drivenAdapterUnitTests, () => {
  profileStoreContract(() => {
    const controlled = controlledProfiles();
    return {
      store: controlled.store,
      occurrences: async () => controlled.transitions.length,
      erase: async (profileId) => controlled.erase(profileId),
    };
  });
});
