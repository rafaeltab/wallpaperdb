import { NoSuchKey } from '@aws-sdk/client-s3';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { type Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Data } from 'effect';
import { z } from 'zod';
import {
  isMaterializedId,
  type MaterializedRendition,
  type SourceFacts,
} from '../../capabilities/sources/index.js';

export class SourceStorageError extends Data.TaggedError('SourceStorageError')<{
  readonly message: string;
}> {}

export class Bounded extends Data.TaggedError('SourceStorageBounded')<{
  readonly bound: 'deadline' | 'shutdown' | 'capacity';
  readonly cause: unknown;
}> {}
export const bounded = (bound: Bounded['bound'], cause: unknown) => new Bounded({ bound, cause });

export const candidateKey = (id: string) => `asset-layout-1/private/candidates/${id}/input`;
export const cropKey = (id: string) => `asset-layout-1/private/candidates/${id}/canonical`;
export const sourceKey = (asset: string, source: string) =>
  `asset-layout-1/assets/${asset}/sources/${source}/original`;
export function materializedKey(asset: string, materializedId: string) {
  if (!isMaterializedId(materializedId))
    throw new SourceStorageError({ message: 'Invalid Materialized identity' });
  return `asset-layout-1/assets/${asset}/materialized/${materializedId}/output`;
}

const factsSchema = z.object({
  model: z.string(),
  mimeType: z.string(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  byteLength: z.number().int().positive(),
  hasAlpha: z.boolean().optional(),
  orientation: z.number().int().min(1).max(8).optional(),
  animation: z
    .object({
      frames: z.number().int().min(2),
      loop: z.number().int().min(0).max(65535),
      delaysMs: z.array(z.number().int().min(0).max(16777215)),
    })
    .optional(),
});

const rejectedSchema = z.object({
  rejected: z.enum([
    'unsupported-source-model',
    'encoded-size-limit',
    'noncanonical-picture',
    'geometry-limit',
    'invalid-image',
  ]),
});

const avifSchema = z.object({ container: z.literal('avif') }).strict();

/** Resizable upfront reservation against a shared `StagedByteBudget`. */
export interface StagedByteReservation {
  readonly bytes: number;
  readonly shrink: (actualBytes: number) => void;
  readonly release: () => void;
}

/** Synchronous process-scoped byte budget shared across disk-staged rendition files. */
export interface StagedByteBudget {
  readonly maxBytes: number;
  readonly usedBytes: () => number;
  readonly reserve: (bytes: number) => (() => void) | null;
  readonly reserveUpTo: (limit: number) => StagedByteReservation | null;
}

export function createStagedByteBudget(maxBytes: number): StagedByteBudget {
  let used = 0;
  return {
    maxBytes,
    usedBytes: () => used,
    reserve(bytes: number) {
      if (used + bytes > maxBytes) return null;
      used += bytes;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        used -= bytes;
      };
    },
    reserveUpTo(limit: number) {
      const reserved = Math.min(limit, maxBytes - used);
      if (reserved <= 0) return null;
      used += reserved;
      let current = reserved;
      let released = false;
      return {
        bytes: reserved,
        shrink(actualBytes: number) {
          if (released || actualBytes >= current) return;
          const next = Math.max(0, actualBytes);
          used -= current - next;
          current = next;
        },
        release() {
          if (released) return;
          released = true;
          used -= current;
          current = 0;
        },
      };
    },
  };
}

export function createTransferBudget(maxConcurrent: number) {
  let active = 0;
  const claim = () => {
    if (active >= maxConcurrent)
      throw new Bounded({ bound: 'capacity', cause: 'storage-transfer-limit' });
    active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      active--;
    };
  };
  return {
    claim,
    async run<A>(work: () => Promise<A>) {
      const release = claim();
      try {
        return await work();
      } finally {
        release();
      }
    },
  };
}

/** The largest facts output of the mandatory inspection worker. A WebP frame uses at least 24
 * encoded bytes (ANMF chunk and frame headers), and its 24-bit delay uses at most eight JSON
 * digits plus a separator. */
export function maxMandatoryFactsBytes(admission: {
  readonly maxBytes: number;
  readonly squareSize?: number | undefined;
}) {
  const timingBytes =
    admission.squareSize === undefined ? 0 : Math.floor(admission.maxBytes / 24) * 9;
  return 1024 + timingBytes;
}

export function parseMandatoryInspection(stdout: Buffer) {
  const parsed: unknown = JSON.parse(stdout.toString('utf8'));
  if (avifSchema.safeParse(parsed).success) return { kind: 'avif' as const };
  const rejected = rejectedSchema.safeParse(parsed);
  if (rejected.success) return { kind: 'rejected' as const, reason: rejected.data.rejected };
  const facts: SourceFacts = factsSchema.parse(parsed);
  return { kind: 'verified' as const, facts };
}

class Oversized extends Data.TaggedError('SourceStorageOversized')<{
  readonly limit: number;
}> {}

export async function stageVerified(
  body: Readable,
  path: string,
  expected: MaterializedRendition,
  signal?: AbortSignal
) {
  const hash = createHash('sha256');
  let length = 0;
  const verify = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      length += chunk.length;
      if (length > expected.facts.byteLength)
        return done(new Oversized({ limit: expected.facts.byteLength }));
      hash.update(chunk);
      done(null, chunk);
    },
  });
  try {
    await pipeline(
      body,
      verify,
      createWriteStream(path, { flags: 'wx' }),
      signal ? { signal } : {}
    );
  } catch (cause) {
    if (cause instanceof Oversized) return false;
    throw cause;
  }
  return length === expected.facts.byteLength && hash.digest('hex') === expected.facts.digest;
}

export const reclaimedBytes = 'Reclaimed Source bytes';
/** Marks a failure in which storage answered that the object is gone, not one to answer. */
export const absent = (cause: unknown): { readonly missing?: true } =>
  cause instanceof NoSuchKey ||
  (cause instanceof SourceStorageError && cause.message === reclaimedBytes)
    ? { missing: true }
    : {};
