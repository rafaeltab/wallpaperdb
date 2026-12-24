import { parseArgs } from 'node:util';
import { recoverAnalysisInput } from '../src/adapters/events/index.js';
import { loadConfig } from '../src/config.js';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { sequence: { type: 'string' } },
});
const sequence = Number(values.sequence);
if (positionals[0] !== 'recover' || !Number.isSafeInteger(sequence) || sequence < 1)
  throw new Error('Usage: operator recover --sequence <quarantine sequence>');
const config = loadConfig();
console.log(
  JSON.stringify(
    await recoverAnalysisInput({ url: config.natsUrl, stream: config.assetStream, sequence })
  )
);
