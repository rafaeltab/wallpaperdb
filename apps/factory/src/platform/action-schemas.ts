import { z } from 'zod';
import { validBranchName } from '../capabilities/rebase/index.js';

const head = z.string().regex(/^[a-f0-9]{40}$/);
const number = z.number().int().positive().safe();
export const actionId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/);
const includedCode = {
  issue: number,
  includes: z.array(number).max(99).optional(),
};

const implementationActionSchema = z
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
          ...includedCode,
          pr: number,
          head,
        })
        .strict(),
      z.object({ kind: z.literal('action'), id: actionId, ...includedCode }).strict(),
    ]),
  })
  .strict();

const branch = z.string().refine(validBranchName);
const pull = z.object({ kind: z.literal('pr'), pr: number, head }).strict();
const actionResult = z.object({ kind: z.literal('action'), id: actionId }).strict();
const rebaseActionSchema = z
  .object({
    id: actionId,
    kind: z.literal('rebase'),
    reason: z.string().min(1).max(16000),
    dependsOn: z.array(actionId).max(1000),
    topic: z.discriminatedUnion('kind', [pull, actionResult]),
    destination: z.discriminatedUnion('kind', [
      pull,
      actionResult,
      z.object({ kind: z.literal('branch'), branch }).strict(),
    ]),
  })
  .strict();

export const proposedActionSchema = z.discriminatedUnion('kind', [
  implementationActionSchema,
  rebaseActionSchema,
]);

const checks = z.array(
  z
    .object({
      name: z.string(),
      state: z.enum(['passed', 'pending', 'skipped', 'failed']),
    })
    .strict()
);
const comparison = z
  .object({
    branch,
    previousTarget: branch,
    target: branch,
    expectedHead: head,
    boundary: head,
    onto: head,
    checks,
  })
  .strict();
const progress = z.discriminatedUnion('phase', [
  z.object({ phase: z.literal('pinned'), comparison }).strict(),
  z.object({ phase: z.literal('replayed'), comparison, head }).strict(),
]);
const cleanRebase = z
  .object({
    branch,
    previousTarget: branch,
    target: branch,
    previousHead: head,
    onto: head,
    previousChecks: checks,
  })
  .strict();

export const actionRecordSchema = z.discriminatedUnion('state', [
  z.object({ action: proposedActionSchema, state: z.literal('queued') }).strict(),
  z
    .object({
      action: proposedActionSchema,
      state: z.literal('running'),
      progress: progress.optional(),
    })
    .strict(),
  z
    .object({
      action: proposedActionSchema,
      state: z.literal('published'),
      publishedRevision: z.number().int().nonnegative().safe().optional(),
      result: z
        .object({
          kind: z.literal('published-pr'),
          pr: number,
          url: z.string().url(),
          head,
          rebase: cleanRebase.optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      action: proposedActionSchema,
      state: z.literal('failed'),
      reason: z.string(),
    })
    .strict(),
]);
