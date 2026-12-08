import { capabilityMutation } from '@wallpaperdb/mutation-testing/vitest';
import { defineNativeConfig } from '@wallpaperdb/vitest-config';
import { configuration } from './vitest.config.ts';

export default defineNativeConfig(
  capabilityMutation(configuration, {
    capabilityTests: [
      'test/health.test.ts',
      'test/maintenance.test.ts',
      'test/picture-attachments.test.ts',
      'test/picture-imports.test.ts',
      'test/pictures.test.ts',
      'test/profile-capability.test.ts',
    ],
  })
);
