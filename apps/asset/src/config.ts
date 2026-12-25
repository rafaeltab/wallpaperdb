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
  // S3 config
  ...S3ConfigSchema.shape,
  // NATS config
  natsUrl: NatsConfigSchema.shape.natsUrl,
  // OTEL config
  ...OtelConfigSchema.shape,
  hdrToolchainDir: z.string().min(1).optional(),
  // Set by the build
  capabilityCode: z.string().min(1).optional(),
  renditionCode: z.string().min(1).optional(),
  // Color Extractor's credential for its analysis inputs
  analysisServiceToken: z.string().min(1).optional(),
  // User's credential for the first Source of its Assets
  firstSourceServiceToken: z.string().min(1).optional(),
  assetStream: z.string().min(1).default('ASSET'),
  userExportServiceToken: z.string().min(32).optional(),
  gatewayBackfillServiceToken: z.string().min(32).optional(),
});

export type Config = z.infer<typeof configSchema> & { readonly authority?: Authority };

/** The Asset files, for the service and its operator. */
export const storageSettings = () => ({
  endpoint: process.env.S3_ENDPOINT,
  accessKeyId: process.env.S3_ACCESS_KEY_ID,
  secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
  bucket: process.env.S3_BUCKET ?? 'wallpapers',
  region: process.env.S3_REGION ?? 'us-east-1',
});

export function loadConfig(): Config {
  const storage = storageSettings();
  const nodeEnv = getEnv('NODE_ENV', 'development');

  const raw = {
    // Server
    port: parseIntEnv(process.env.PORT, 3003),
    nodeEnv,

    // Database
    databaseUrl: process.env.DATABASE_URL,

    // S3
    s3Endpoint: storage.endpoint,
    s3AccessKeyId: storage.accessKeyId,
    s3SecretAccessKey: storage.secretAccessKey,
    s3Bucket: storage.bucket,
    s3Region: storage.region,

    // NATS
    natsUrl: process.env.NATS_URL,

    // OTEL
    otelEndpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
    otelServiceName: getEnv('OTEL_SERVICE_NAME', 'asset'),

    // Asset-specific
    hdrToolchainDir: process.env.ASSET_HDR_TOOLCHAIN_DIR,
    capabilityCode: process.env.ASSET_CAPABILITY_CODE,
    renditionCode: process.env.ASSET_RENDITION_CODE,
    analysisServiceToken: process.env.ASSET_ANALYSIS_SERVICE_TOKEN,
    firstSourceServiceToken: process.env.ASSET_FIRST_SOURCE_SERVICE_TOKEN,
    assetStream: getEnv('ASSET_STREAM', 'ASSET'),
    userExportServiceToken: process.env.USER_EXPORT_SERVICE_TOKEN || undefined,
    gatewayBackfillServiceToken: process.env.GATEWAY_BACKFILL_SERVICE_TOKEN || undefined,
  };

  return {
    ...configSchema.parse(raw),
    authority: readAuthority(process.env.ASSET_AUTHORITY_FILE ?? './.authority.json'),
  };
}
