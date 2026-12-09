import { z } from 'zod';
const executionProviderSchema = z.enum(['codex', 'claudeAgent', 'antigravity']);
export const executionSettingsSchema = z
  .object({
    provider: executionProviderSchema.optional(),
    model: z.string().trim().min(1).max(200),
    effort: z.string().min(1).max(100).nullable(),
    mode: z.enum(['standard', 'fast']).nullable(),
    ultracode: z.boolean().nullable().optional(),
    permissionLevel: z
      .enum(['approval-required', 'auto-accept-edits', 'auto', 'full-access'])
      .nullable(),
  })
  .strict();

export const observedExecutionSchema = z
  .object({
    provider: executionProviderSchema.optional(),
    model: z.string(),
    effort: z.string().nullable(),
    serviceTier: z.string().nullable(),
    fastMode: z.boolean().nullable().optional(),
    ultracode: z.boolean().nullable().optional(),
    permissionLevel: z.string(),
  })
  .strict();
