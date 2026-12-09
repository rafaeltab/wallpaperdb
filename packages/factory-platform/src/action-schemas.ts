import { z } from 'zod';
import { validBranchName } from '@wallpaperdb/factory-capabilities/rebase';

const head = z.string().regex(/^[a-f0-9]{40}$/);
const number = z.number().int().positive().safe();
export const actionId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/);
const conflictId = z.string().regex(/^conflict:[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/);
const repairId = z.string().regex(/^repair:[1-9][0-9]*:[a-f0-9]{40}:[0-9]+(?::[1-9][0-9]*)?$/);
const referenceId = z.union([actionId, conflictId, repairId]);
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
    dependsOn: z.array(referenceId).max(1000),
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
      z.object({ kind: z.literal('action'), id: referenceId, ...includedCode }).strict(),
    ]),
  })
  .strict();

const branch = z.string().refine(validBranchName);
const pull = z.object({ kind: z.literal('pr'), pr: number, head }).strict();
const actionResult = z.object({ kind: z.literal('action'), id: referenceId }).strict();
const rebaseActionSchema = z
  .object({
    id: actionId,
    kind: z.literal('rebase'),
    reason: z.string().min(1).max(16000),
    dependsOn: z.array(referenceId).max(1000),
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

const planActionSchema = z.discriminatedUnion('kind', [
  implementationActionSchema,
  rebaseActionSchema,
  z
    .object({
      id: conflictId,
      kind: z.literal('conflict-resolution'),
      reason: z.string().min(1).max(16000),
      dependsOn: z.tuple([]),
      rebase: actionId,
    })
    .strict(),
  z
    .object({
      id: repairId,
      kind: z.literal('ci-repair'),
      reason: z.string().min(1).max(16000),
      dependsOn: z.tuple([referenceId]),
      pr: number,
      head,
    })
    .strict(),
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
const classification = z.enum(['simple', 'complex']);
const resolutionId = z.string().min(1);
const progress = z.discriminatedUnion('phase', [
  z.object({ phase: z.literal('pinned'), comparison }).strict(),
  z.object({ phase: z.literal('conflicted'), comparison, id: resolutionId }).strict(),
  z.object({ phase: z.literal('reviewing'), comparison, id: resolutionId, head }).strict(),
  z
    .object({
      phase: z.literal('replayed'),
      comparison,
      head,
      classification: classification.optional(),
    })
    .strict(),
]);
const publishedRebase = z
  .object({
    branch,
    previousTarget: branch,
    target: branch,
    previousHead: head,
    onto: head,
    previousChecks: checks,
    classification: classification.optional(),
  })
  .strict();

const ciFailure = z
  .object({
    head,
    checks: z.array(z.string()),
    observedRevision: z.number().int().nonnegative().safe().optional(),
  })
  .strict();
const advancedCiFailure = ciFailure.extend({ verified: z.boolean() });
const actionFields = {
  action: planActionSchema,
  failingChecks: z.array(z.string()).optional(),
  failureObservedRevision: z.number().int().nonnegative().safe().optional(),
  ciPassProbe: z.number().int().nonnegative().safe().optional(),
  advancedFailures: z.array(advancedCiFailure).optional(),
  repairSlot: z.literal(true).optional(),
};
export const actionRecordSchema = z.discriminatedUnion('state', [
  z.object({ ...actionFields, state: z.literal('queued') }).strict(),
  z
    .object({
      ...actionFields,
      state: z.literal('running'),
      progress: progress.optional(),
      conflictSlot: z.literal(true).optional(),
    })
    .strict(),
  z
    .object({
      ...actionFields,
      state: z.literal('published'),
      publishedRevision: z.number().int().nonnegative().safe().optional(),
      repairObservedRevision: z.number().int().nonnegative().safe().optional(),
      repairObservedHead: head.optional(),
      repairConfirmedRevision: z.number().int().nonnegative().safe().optional(),
      observedFailures: z.array(ciFailure).optional(),
      repairRetired: z.literal(true).optional(),
      repairRecheckAt: z.number().int().nonnegative().safe().optional(),
      result: z
        .object({
          kind: z.literal('published-pr'),
          pr: number,
          url: z.string().url(),
          head,
          rebase: publishedRebase.optional(),
          passingChecks: z.array(z.string()).optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      ...actionFields,
      state: z.literal('failed'),
      reason: z.string(),
      attemptedChecks: z.array(z.string()).optional(),
      failedHead: head.optional(),
    })
    .strict(),
]);
