import { testRestackRestart } from './fixtures/restack-restart.js';

testRestackRestart('base');
testRestackRestart('group');
testRestackRestart('recovery-send');
testRestackRestart('base', 'base');
testRestackRestart('group', 'group');
testRestackRestart('base', 'ci');
