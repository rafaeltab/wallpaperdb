import {
  DatabaseConfigSchema,
  getEnv,
  NatsConfigSchema,
  OtelConfigSchema,
  parseIntEnv,
  S3ConfigSchema,
  ServerConfigSchema,
} from '@wallpaperdb/config';
import { config as loadEnv } from 'dotenv';
import { z } from 'zod';
import { readAuthority, type Authority } from './authority.js';

// Load environment variables from .env file
loadEnv();

// Compose full config from shared schemas + asset-specific fields
const configSchema = z.object({
  // Server config
  ...ServerConfigSchema.shape,
  // Database config
  ...DatabaseConfigSchema.shape,
  // S3 config (read-only access)
  ...S3ConfigSchema.shape,
  profilePictureBucket: z.string().min(1).default('profile-pictures'),
  // NATS config (event consumer)
  ...NatsConfigSchema.shape,
  // OTEL config
  ...OtelConfigSchema.shape,
  // Asset-specific config (resize limits)
  maxResizeWidth: z.number().int().positive().default(7680), // 8K width
  maxResizeHeight: z.number().int().positive().default(4320), // 8K height
  userServiceUrl: z.string().url().optional(),
  userAssetServiceToken: z.string().min(1).optional(),
  hdrToolchainDir: z.string().min(1).optional(),
  // Set by the build
  capabilityCode: z.string().min(1).optional(),
  // Color Extractor's credential for its analysis inputs
  analysisServiceToken: z.string().min(1).optional(),
  // User's credential for the first Source of its Assets
  firstSourceServiceToken: z.string().min(1).optional(),
  assetStream: z.string().min(1).default('ASSET'),
});

export type Config = z.infer<typeof configSchema> & { readonly authority?: Authority };

export function loadConfig(): Config {
  const nodeEnv = getEnv('NODE_ENV', 'development');

  const raw = {
    // Server
    port: parseIntEnv(process.env.PORT, 3003), // Different port from ingestor (3001) and docs (3002)
    nodeEnv,

    // Database
    databaseUrl: process.env.DATABASE_URL,

    // S3 (read-only access)
    s3Endpoint: process.env.S3_ENDPOINT,
    s3AccessKeyId: process.env.S3_ACCESS_KEY_ID,
    s3SecretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
    s3Bucket: getEnv('S3_BUCKET', 'wallpapers'),
    s3Region: getEnv('S3_REGION', 'us-east-1'),
    profilePictureBucket: getEnv('PROFILE_PICTURE_BUCKET', 'profile-pictures'),

    // NATS
    natsUrl: process.env.NATS_URL,
    natsStream: getEnv('NATS_STREAM', 'WALLPAPER'),

    // OTEL
    otelEndpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
    otelServiceName: getEnv('OTEL_SERVICE_NAME', 'asset'),

    // Asset-specific
    maxResizeWidth: parseIntEnv(process.env.MAX_RESIZE_WIDTH, 7680),
    maxResizeHeight: parseIntEnv(process.env.MAX_RESIZE_HEIGHT, 4320),
    userServiceUrl: process.env.USER_SERVICE_URL,
    userAssetServiceToken: process.env.USER_MEDIA_SERVICE_TOKEN,
    hdrToolchainDir: process.env.ASSET_HDR_TOOLCHAIN_DIR,
    capabilityCode: process.env.ASSET_CAPABILITY_CODE,
    analysisServiceToken: process.env.ASSET_ANALYSIS_SERVICE_TOKEN,
    firstSourceServiceToken: process.env.ASSET_FIRST_SOURCE_SERVICE_TOKEN,
    assetStream: getEnv('ASSET_STREAM', 'ASSET'),
  };

  return {
    ...configSchema.parse(raw),
    authority: readAuthority(process.env.ASSET_AUTHORITY_FILE ?? './.authority.json'),
  };
}
