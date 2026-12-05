import { z } from 'zod';

const head = z.string().regex(/^[a-f0-9]{40}$/);
const number = z.number().int().positive().safe();
export const actionId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/);

export const implementationActionSchema = z
  .object({
    id: actionId,
    kind: z.literal('implement'),
    issue: number,
    reason: z.string().min(1).max(16000),
    dependsOn: z.array(actionId).max(1000),
    base: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('main') }).strict(),
      z
        .object({
          kind: z.literal('pr'),
          issue: number,
          pr: number,
          head,
          includes: z.array(number).max(99).optional(),
        })
        .strict(),
    ]),
  })
  .strict();

export const actionRecordSchema = z.discriminatedUnion('state', [
  z.object({ action: implementationActionSchema, state: z.literal('queued') }).strict(),
  z.object({ action: implementationActionSchema, state: z.literal('running') }).strict(),
  z
    .object({
      action: implementationActionSchema,
      state: z.literal('published'),
      result: z
        .object({ kind: z.literal('published-pr'), pr: number, url: z.string().url(), head })
        .strict(),
    })
    .strict(),
  z
    .object({
      action: implementationActionSchema,
      state: z.literal('failed'),
      reason: z.string(),
    })
    .strict(),
]);
