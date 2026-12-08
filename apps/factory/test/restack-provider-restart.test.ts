import { testRestackRestart } from './fixtures/restack-restart.js';
import { describe } from 'vitest';
import { serviceCompositionTests } from './helpers/tags.js';

describe('restack provider restart', serviceCompositionTests, () => {
  testRestackRestart('base');
  testRestackRestart('group');
  testRestackRestart('recovery-send');
  testRestackRestart('base', 'base');
  testRestackRestart('group', 'group');
  testRestackRestart('base', 'ci');
});
