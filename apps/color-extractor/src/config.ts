import { readFileSync } from 'node:fs';
import {
  getEnv,
  NatsConfigSchema,
  OtelConfigSchema,
  parseIntEnv,
  ServerConfigSchema,
} from '@wallpaperdb/config';
import { config as loadEnv } from 'dotenv';
import { z } from 'zod';

loadEnv();

/** Reading an Asset's analysis inputs, and telling an operator about the ones that fail. */
const analysisSchema = z.object({
  assetServiceUrl: z.string().url(),
  serviceToken: z.string().min(1),
  databaseUrl: z.string().url(),
  operatorNotification: z.object({ url: z.string().url(), token: z.string().min(1) }),
});
const operatorFileSchema = z.object({
  operatorNotification: z.object({ token: z.string().min(1) }),
});

const configSchema = z.object({
  ...ServerConfigSchema.shape,
  ...NatsConfigSchema.shape,
  ...OtelConfigSchema.shape,
  assetStream: z.string().min(1).default('ASSET'),
  gatewayBackfillServiceToken: z.string().min(32).optional(),
  analysis: analysisSchema,
});

export type Config = z.infer<typeof configSchema>;

function analysisFromEnvironment() {
  return {
    assetServiceUrl: process.env.ASSET_SERVICE_URL,
    serviceToken: process.env.ASSET_ANALYSIS_SERVICE_TOKEN,
    databaseUrl: process.env.DATABASE_URL,
    operatorNotification: {
      url: process.env.OPERATOR_NOTIFICATION_URL,
      token: operatorFileSchema.parse(
        JSON.parse(
          readFileSync(process.env.OPERATOR_NOTIFICATION_FILE ?? './.operator-inbox.json', 'utf8')
        )
      ).operatorNotification.token,
    },
  };
}

export function loadConfig(): Config {
  const nodeEnv = getEnv('NODE_ENV', 'development');

  const raw = {
    port: parseIntEnv(process.env.PORT, 3007),
    nodeEnv,

    natsUrl: process.env.NATS_URL,
    natsStream: getEnv('NATS_STREAM', 'WALLPAPER'),
    assetStream: getEnv('ASSET_STREAM', 'ASSET'),
    analysis: analysisFromEnvironment(),
    gatewayBackfillServiceToken: process.env.GATEWAY_BACKFILL_SERVICE_TOKEN || undefined,

    otelEndpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
    otelServiceName: getEnv('OTEL_SERVICE_NAME', 'wallpaperdb-color-extractor'),
  };

  return configSchema.parse(raw);
}
