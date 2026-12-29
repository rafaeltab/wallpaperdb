import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { AssetIdentifierSchema, OwnerValueSchema } from '@wallpaperdb/events/schemas';
import { z } from 'zod';
import { largestCapabilitiesMessage } from './adapters/capability-message/index.js';
import { initialNativeLimits, nativeLimitsSchema } from './adapters/native/index.js';
import {
  canonicalJson,
  hdrAnimationCeiling,
  initialInspectionTimeoutMs,
  initialRenditionLimits,
  initialReuseQualityGate,
  initialSourcePolicies,
  type RenditionLimits,
  resolveMaterialization,
  resolveRenditionLimits,
  resolveReuseQualityGate,
  resolveSourceOperations,
} from './capabilities/sources/index.js';

const credential = z
  .object({ user: AssetIdentifierSchema, password: z.string().min(1), revision: OwnerValueSchema })
  .strict();
const streamBudget = z
  .object({
    maxBytes: z.number().int().min(65536).max(Number.MAX_SAFE_INTEGER),
    maxMessages: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
const httpsUrl = z
  .string()
  .url()
  .refine((value) => new URL(value).protocol === 'https:');
const provider = z
  .object({
    adapter: z.literal('clerk'),
    ownerNamespace: OwnerValueSchema,
    issuer: httpsUrl,
    jwksUrl: httpsUrl,
    tokenProfile: z.literal('session'),
    authorizedParties: z.array(z.string().url()),
    requireAuthorizedParty: z.boolean().default(false),
    audience: z.array(OwnerValueSchema),
  })
  .strict()
  .refine(
    (value) => new URL(value.jwksUrl).origin === new URL(value.issuer).origin,
    'Issuer and JWKS must share an origin'
  );
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const sourcePolicy = z
  .object({
    maxActiveSources: positive,
    maxCandidates: positive,
    aspectRatioTolerance: z.number().finite().min(0).max(1).default(0.03),
    operations: z.array(z.enum(['add', 'replace-one', 'replace-set'])).min(1),
    admission: z
      .object({
        maxBytes: positive,
        maxPixels: positive,
        maxAxis: positive,
        squareSize: positive.optional(),
        // Animated HDR classes stay disabled until their inspection is qualified.
        sourceModels: z
          .array(
            z.enum([
              'sdr-jpeg',
              'sdr-png',
              'sdr-webp',
              'animated-sdr-webp',
              'hdr-pq-avif',
              'hdr-hlg-avif',
              'animated-hdr-pq-avif',
              'gain-map-iso-jpeg',
              'gain-map-ultra-hdr-jpeg',
              'gain-map-apple-jpeg',
              'gain-map-apple-maker-note-jpeg',
            ])
          )
          .min(1),
      })
      .strict(),
    retention: z.object({ evidenceMs: positive, candidateMs: positive }).strict(),
    temporaryInput: z.object({ maxBytes: positive, abandonedMs: positive }).strict(),
    materialization: z
      .object({ renditions: z.array(z.record(z.string(), z.unknown())) })
      .strict()
      .optional(),
  })
  .strict();
const schema = z
  .object({
    revision: OwnerValueSchema,
    operatorNotification: z
      .object({
        url: z
          .string()
          .url()
          .refine((value) => ['http:', 'https:'].includes(new URL(value).protocol)),
        token: z.string().min(1),
        revision: OwnerValueSchema,
      })
      .strict(),
    broker: z
      .object({
        service: credential,
        operator: credential,
        maxAckPending: z.number().int().min(2).max(10000),
        streams: z
          .object({
            ASSET_COMMANDS: streamBudget,
            ASSET_RESULTS: streamBudget,
            ASSET_QUARANTINE: streamBudget,
            ASSET_OPERATIONS: streamBudget,
          })
          .strict(),
      })
      .strict(),
    /** Broker credentials of the contributor erasure between User and Wallpaper. Asset only
     * provisions their account. */
    contributorErasure: z
      .object({ operator: credential, user: credential, wallpaper: credential })
      .strict(),
    /** Broker credentials of User's erasure ledger, which can live on a NATS server of its own. Asset
     * only provisions its account. */
    erasureLedger: z
      .object({ operator: credential, user: credential, natsUrl: z.string().url().optional() })
      .strict(),
    applications: z.record(
      AssetIdentifierSchema,
      z
        .object({
          ownerNamespace: OwnerValueSchema,
          allowedOperations: z.array(z.enum(['create', 'delete', 'erase-owner'])).min(1),
          allowedTypes: z.array(AssetIdentifierSchema).min(1),
          credentials: z.array(credential).min(1),
        })
        .strict()
    ),
    identityProviders: z.record(AssetIdentifierSchema, provider),
    assetTypes: z.record(AssetIdentifierSchema, sourcePolicy),
    sourceOperations: z
      .object({
        readLifetimeMs: positive.max(3600000).optional(),
        reclamationTimeoutMs: positive.max(30000).optional(),
        transferTimeoutMs: z.number().int().min(1000).max(600000).optional(),
        maxConcurrentTransfers: z.number().int().min(1).max(512).optional(),
        // Also decides how long an animated HDR picture may be. A longer one takes longer to crop,
        // so raise `renditionProcessing.timeoutMs` with it.
        maxStagedBytes: z.number().int().min(1).max(4294967296).optional(),
      })
      .strict()
      .default({})
      .transform(resolveSourceOperations),
    nativeProcessing: nativeLimitsSchema.default(initialNativeLimits),
    inspection: z
      .object({
        // Measured worst admitted wallpaper path: 0.75 s and 340 MiB child RSS (scripts/measure-inspection.ts).
        timeoutMs: z.number().int().min(1000).max(600000),
      })
      .strict()
      .default({ timeoutMs: initialInspectionTimeoutMs }),
    renditionProcessing: z
      .object({
        // Confirmed 64 MiB cap and measured 8K/33.18 MP SDR resize and materialization limits
        // (scripts/measure-renditions.ts, scripts/measure-materialization.ts).
        maxOutputBytes: z.number().int().min(1).max(268435456).optional(),
        timeoutMs: z.number().int().min(1000).max(600000).optional(),
        maxWidth: z.number().int().min(1).max(20000).optional(),
        maxHeight: z.number().int().min(1).max(20000).optional(),
        maxPixels: z.number().int().min(1).max(100000000).optional(),
        maxAnimationFrames: z.number().int().min(1).max(100000).optional(),
        maxAnimationPixels: z.number().int().min(1).max(1000000000).optional(),
      })
      .strict()
      .default(initialRenditionLimits)
      .transform(resolveRenditionLimits),
    renditionReuse: z
      .object({
        lossyMaxPsnrLossDb: z.number().min(0).max(10).optional(),
        lossyMaxP999IncreaseLevels: z.number().int().min(0).max(255).optional(),
        losslessMinPsnrDb: z.number().min(20).max(100).optional(),
        losslessMaxP999Levels: z.number().int().min(0).max(255).optional(),
      })
      .strict()
      .default(initialReuseQualityGate)
      .transform(resolveReuseQualityGate),
    delivery: z
      .object({
        maxAttempts: z.number().int().min(1).max(100),
        retryDelayMs: z.number().int().min(1).max(30000),
        pollMs: z.number().int().min(1).max(30000),
        shutdownTimeoutMs: z.number().int().min(1).max(30000),
      })
      .strict(),
  })
  .strict();
export type IdentityProvider = z.infer<typeof provider>;
function validateAuthorityRelationships(parsed: z.infer<typeof schema>) {
  const namespaces = new Set(
    Object.values(parsed.identityProviders).map((entry) => entry.ownerNamespace)
  );
  if (
    new Set(Object.values(parsed.identityProviders).map((entry) => entry.issuer)).size !==
    Object.keys(parsed.identityProviders).length
  )
    throw new Error('Each configured issuer must select one Owner namespace');
  const users = new Set<string>();
  const credentials = [
    parsed.broker.service,
    parsed.broker.operator,
    ...Object.values(parsed.contributorErasure),
    parsed.erasureLedger.operator,
    parsed.erasureLedger.user,
    ...Object.values(parsed.applications).flatMap((entry) => entry.credentials),
  ];
  for (const entry of credentials) {
    if (users.has(entry.user) || entry.user === 'legacy')
      throw new Error('Credential users must be unique');
    users.add(entry.user);
  }
  for (const entry of Object.values(parsed.applications)) {
    if (
      !namespaces.has(entry.ownerNamespace) ||
      entry.allowedTypes.some((type) => !Object.hasOwn(parsed.assetTypes, type))
    )
      throw new Error('Application references an unknown type or Owner namespace');
  }
  return users;
}

function processingLimits(parsed: z.infer<typeof schema>): RenditionLimits {
  const { admission, temporaryInput } = parsed.assetTypes.picture ?? initialSourcePolicies.picture;
  return {
    ...parsed.renditionProcessing,
    hdrAnimation: hdrAnimationCeiling({
      maxStagedBytes: parsed.sourceOperations.maxStagedBytes,
      maxInputBytes: temporaryInput.maxBytes,
      maxOutputBytes: admission.maxBytes,
      maxAnimationPixels: parsed.renditionProcessing.maxAnimationPixels,
      outputSize: admission.squareSize ?? initialSourcePolicies.picture.admission.squareSize,
    }),
  };
}

function validatePicturePolicy(picture: z.infer<typeof schema>['assetTypes'][string] | undefined) {
  if (!picture) return;
  if (
    picture.maxActiveSources !== 1 ||
    picture.operations.some((operation) => !['add', 'replace-set'].includes(operation)) ||
    picture.admission.squareSize === undefined ||
    picture.admission.sourceModels.some(
      (model) =>
        ![
          'sdr-webp',
          'animated-sdr-webp',
          'hdr-pq-avif',
          'hdr-hlg-avif',
          'animated-hdr-pq-avif',
          'gain-map-iso-jpeg',
          'gain-map-ultra-hdr-jpeg',
          'gain-map-apple-jpeg',
          'gain-map-apple-maker-note-jpeg',
        ].includes(model)
    )
  )
    throw new Error(
      'Picture policy requires one canonical WebP, HDR AVIF or gain-map JPEG Source and full-set replacement'
    );
  const pictureModels = picture.admission.sourceModels;
  if (
    pictureModels.some((model) => model.startsWith('gain-map-')) &&
    !pictureModels.includes('gain-map-iso-jpeg')
  )
    throw new Error('Picture policy requires gain-map-iso-jpeg, the model of every gain-map crop');
}

export function parseAuthority(input: unknown) {
  const parsed = schema.parse(input);
  validatePicturePolicy(parsed.assetTypes.picture);
  const users = validateAuthorityRelationships(parsed);
  const renditionProcessing = processingLimits(parsed);
  const materialization = resolveMaterialization({
    types: Object.fromEntries(
      Object.entries(parsed.assetTypes).map(([type, policy]) => [
        type,
        policy.materialization?.renditions ?? [],
      ])
    ),
    limits: parsed.renditionProcessing,
    reuse: parsed.renditionReuse,
  });
  if (materialization.kind === 'invalid')
    throw new Error(`Materialization cannot be activated: ${materialization.reason}`);
  const policies = Object.values(parsed.assetTypes);
  const largest = largestCapabilitiesMessage({
    // Far more Sources than any message holds, so the bound only keeps this check cheap.
    maxActiveSources: Math.min(1024, Math.max(1, ...policies.map((type) => type.maxActiveSources))),
    maxAxis: Math.max(1, ...policies.map((type) => type.admission.maxAxis)),
    limits: renditionProcessing,
  });
  if (largest.kind === 'unpublishable')
    throw new Error(`Asset capabilities could not be announced: ${largest.cause}`);
  const applications = Object.fromEntries(
    Object.entries(parsed.applications).map(([id, entry]) => [
      id,
      {
        ...entry,
        id,
        createSubject: `asset.commands.${id}.create`,
        deleteSubject: `asset.commands.${id}.delete`,
        // Absent without the grant, so adding the operation left existing identities unchanged.
        ...(entry.allowedOperations.includes('erase-owner')
          ? { eraseOwnerSubject: `asset.commands.${id}.erase-owner` }
          : {}),
        resultSubject: `asset.results.${id}`,
        resultConsumer: `results_${id}`,
        inboxPrefix: `_ASSET_INBOX.${id}`,
        account: `ASSET_${id}`,
        serviceUser: `${parsed.broker.service.user}_${id}`,
        operatorUser: `${parsed.broker.operator.user}_${id}`,
      },
    ])
  );
  for (const application of Object.values(applications)) {
    for (const user of [application.serviceUser, application.operatorUser]) {
      if (users.has(user)) throw new Error('Derived broker users must be unique');
      users.add(user);
    }
  }
  const { contributorErasure: _contributorErasure, erasureLedger: _erasureLedger, ...own } = parsed;
  const effective = {
    ...own,
    operatorNotification: {
      url: parsed.operatorNotification.url,
      revision: parsed.operatorNotification.revision,
    },
    broker: {
      ...parsed.broker,
      service: { user: parsed.broker.service.user, revision: parsed.broker.service.revision },
      operator: { user: parsed.broker.operator.user, revision: parsed.broker.operator.revision },
    },
    applications: Object.fromEntries(
      Object.entries(applications).map(([id, entry]) => [
        id,
        {
          ...entry,
          credentials: entry.credentials.map(({ user, revision }) => ({ user, revision })),
        },
      ])
    ),
  };
  const active = {
    revision: createHash('sha256').update(materialization.fingerprint).digest('hex'),
    targets: materialization.targets,
  };
  return {
    ...parsed,
    renditionProcessing,
    applications,
    materialization: active,
    // The materialization revision also pins code-owned stored profiles, so it joins the identity.
    identity: createHash('sha256')
      .update(canonicalJson({ ...effective, materializationRevision: active.revision }))
      .digest('hex'),
  };
}
export type Authority = ReturnType<typeof parseAuthority>;
export function readAuthority(path: string): Authority {
  return parseAuthority(JSON.parse(readFileSync(path, 'utf8')));
}
