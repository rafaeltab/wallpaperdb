import { testRestackRestart } from './fixtures/restack-restart.js';
import { describe } from 'vitest';
import { serviceCompositionTests } from './helpers/tags.js';

describe('restack restart', serviceCompositionTests, () => {
  testRestackRestart('local');
  testRestackRestart('remote');
  testRestackRestart('restack');
  testRestackRestart('local', 'dirty');
  testRestackRestart('conflict', 'dirty');
  testRestackRestart('local', 'commit');
  testRestackRestart('remote', 'remote');
});
