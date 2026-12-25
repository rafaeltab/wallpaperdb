import {
  DatabaseConfigSchema,
  getEnv,
  NatsConfigSchema,
  OtelConfigSchema,
  parseIntEnv,
  ServerConfigSchema,
} from '@wallpaperdb/config';
import { config as loadEnv } from 'dotenv';
import { z } from 'zod';

import { parseAttachmentConfig, readAttachmentConfig } from './attachment-config.js';

loadEnv();

/** How User submits imported pictures to Asset, once both settings are present. */
export function pictureImportAccess(config: {
  readonly assetServiceUrl?: string;
  readonly assetFirstSourceServiceToken?: string;
}) {
  const { assetServiceUrl: origin, assetFirstSourceServiceToken: token } = config;
  return origin && token ? { origin, token } : undefined;
}

const configSchema = z
  .object({
    ...ServerConfigSchema.shape,
    ...DatabaseConfigSchema.shape,
    ...NatsConfigSchema.shape,
    ...OtelConfigSchema.shape,
    clerkSecretKey: z.string().min(1).optional(),
    clerkPublishableKey: z.string().min(1).optional(),
    clerkWebhookSigningSecret: z.string().min(1).optional(),
    profileHandleMinLength: z.number().int().min(1).max(63),
    profileHandleMaxLength: z.number().int().min(1).max(64),
    profileDisplayNameMaxLength: z.number().int().positive(),
    profileBiographyMaxLength: z.number().int().positive(),
    profileRetainedAliasLimit: z.number().int().nonnegative(),
    profileEvidenceRetentionDays: z.number().int().positive(),
    profilePictureMaxBytes: z.number().int().positive(),
    profilePictureMaxPixels: z.number().int().positive(),
    profilePictureMaxDecodedBytes: z.number().int().positive(),
    profilePictureImportTimeoutMs: z.number().int().positive(),
    profilePictureImportHosts: z.array(z.string().min(1)).min(1),
    wallpaperServiceUrl: z.string().url().optional(),
    assetServiceUrl: z.string().url().optional(),
    userExportServiceToken: z.string().min(32).optional(),
    gatewayBackfillServiceToken: z.string().min(32).optional(),
    attachmentWorkflow: z.unknown().transform(parseAttachmentConfig).optional(),
    assetFirstSourceServiceToken: z.string().min(1).optional(),
  })
  .superRefine((config, context) => {
    if (config.profileHandleMinLength > config.profileHandleMaxLength) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Profile Handle minimum length must not exceed its maximum length',
      });
    }
    if (config.nodeEnv !== 'test' && !config.clerkSecretKey) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['clerkSecretKey'],
        message: 'CLERK_SECRET_KEY is required outside tests',
      });
    }
    if (config.attachmentWorkflow && !pictureImportAccess(config))
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['attachmentWorkflow'],
        message:
          'USER_ASSET_WORKFLOW_FILE also needs ASSET_SERVICE_URL and ASSET_FIRST_SOURCE_SERVICE_TOKEN',
      });
    if (config.nodeEnv === 'production' && !config.clerkWebhookSigningSecret) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['clerkWebhookSigningSecret'],
        message: 'CLERK_WEBHOOK_SIGNING_SECRET is required in production',
      });
    }
  });

export type Config = z.infer<typeof configSchema>;

export function loadConfig(): Config {
  const nodeEnv = getEnv('NODE_ENV', 'development');

  const raw = {
    port: parseIntEnv(process.env.PORT, 3009),
    nodeEnv,
    databaseUrl: process.env.DATABASE_URL,
    natsUrl: process.env.NATS_URL,
    natsStream: getEnv('NATS_STREAM', 'WALLPAPER'),
    otelEndpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
    otelServiceName: getEnv('OTEL_SERVICE_NAME', 'user'),
    clerkSecretKey: process.env.CLERK_SECRET_KEY,
    clerkPublishableKey: process.env.CLERK_PUBLISHABLE_KEY,
    clerkWebhookSigningSecret: process.env.CLERK_WEBHOOK_SIGNING_SECRET || undefined,
    profileHandleMinLength: parseIntEnv(process.env.PROFILE_HANDLE_MIN_LENGTH, 1),
    profileHandleMaxLength: parseIntEnv(process.env.PROFILE_HANDLE_MAX_LENGTH, 30),
    profileDisplayNameMaxLength: parseIntEnv(process.env.PROFILE_DISPLAY_NAME_MAX_LENGTH, 80),
    profileBiographyMaxLength: parseIntEnv(process.env.PROFILE_BIOGRAPHY_MAX_LENGTH, 5000),
    profileRetainedAliasLimit: parseIntEnv(process.env.PROFILE_RETAINED_ALIAS_LIMIT, 3),
    profileEvidenceRetentionDays: parseIntEnv(process.env.PROFILE_EVIDENCE_RETENTION_DAYS, 30),
    profilePictureMaxBytes: parseIntEnv(process.env.PROFILE_PICTURE_MAX_BYTES, 5 * 1024 * 1024),
    profilePictureMaxPixels: parseIntEnv(process.env.PROFILE_PICTURE_MAX_PIXELS, 16_000_000),
    profilePictureMaxDecodedBytes: parseIntEnv(
      process.env.PROFILE_PICTURE_MAX_DECODED_BYTES,
      512 * 1024 * 1024
    ),
    profilePictureImportTimeoutMs: parseIntEnv(
      process.env.PROFILE_PICTURE_IMPORT_TIMEOUT_MS,
      10_000
    ),
    profilePictureImportHosts: (
      getEnv('PROFILE_PICTURE_IMPORT_HOSTS', 'img.clerk.com,images.clerk.dev') ?? ''
    )
      .split(',')
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean),
    wallpaperServiceUrl: process.env.WALLPAPER_SERVICE_URL || undefined,
    assetServiceUrl: process.env.ASSET_SERVICE_URL || undefined,
    userExportServiceToken: process.env.USER_EXPORT_SERVICE_TOKEN || undefined,
    gatewayBackfillServiceToken: process.env.GATEWAY_BACKFILL_SERVICE_TOKEN || undefined,
    attachmentWorkflow: process.env.USER_ASSET_WORKFLOW_FILE
      ? readAttachmentConfig(process.env.USER_ASSET_WORKFLOW_FILE)
      : undefined,
    assetFirstSourceServiceToken: process.env.ASSET_FIRST_SOURCE_SERVICE_TOKEN,
  };

  return configSchema.parse(raw);
}
