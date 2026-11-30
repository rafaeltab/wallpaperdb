import { testRestackRestart } from './fixtures/restack-restart.js';

testRestackRestart('local');
testRestackRestart('remote');
testRestackRestart('restack');
testRestackRestart('local', 'dirty');
testRestackRestart('conflict', 'dirty');
testRestackRestart('local', 'commit');
testRestackRestart('remote', 'remote');
