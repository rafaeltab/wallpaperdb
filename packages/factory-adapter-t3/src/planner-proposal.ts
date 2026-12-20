import { proposedActionSchema } from '@wallpaperdb/factory-platform';
import { z } from 'zod';
import { T3AdapterError } from './errors.js';
const reason = z.string().min(1).max(16000);
const proposalSchema = z
  .object({
    requestId: z.string(),
    additions: z.array(proposedActionSchema).max(1000).optional(),
    // Runs prompted before the selection was retired still return an empty list.
    selected: z.tuple([]).optional(),
    deferred: z
      .array(z.object({ issue: z.number().int().positive().safe(), reason }).strict())
      .max(1000),
  })
  .strict();

export function translateProposal(
  messages: readonly { role: string; runId?: string; text: string }[],
  requestId: string
) {
  const final = messages.filter((m) => m.role !== 'system').at(-1);
  if (final?.role !== 'assistant')
    throw new T3AdapterError({ message: 'Missing planner response' });
  const proposal = proposalSchema.parse(JSON.parse(final?.text ?? 'null'));
  if (proposal.requestId !== requestId)
    throw new T3AdapterError({ message: 'Planner request mismatch' });
  return {
    deferred: proposal.deferred,
    additions: proposal.additions,
  };
}
