import type { FileDecision, FileRecord } from './contract.js';

export function decideFile({ asset, inUse, cleanup }: FileRecord): FileDecision {
  if (asset === 'missing') return 'unowned';
  if (inUse) return 'in-use';
  if (cleanup === 'open') return 'waiting';
  if (cleanup === 'completed' || asset === 'deleted') return 'reclaim';
  return 'unrecorded';
}
