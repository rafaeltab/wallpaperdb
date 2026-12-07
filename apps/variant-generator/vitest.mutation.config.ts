import { defineNativeConfig } from '@wallpaperdb/vitest-config';
import { configuration as base } from './vitest.config.ts';

export default defineNativeConfig(
  {
    ...base,
    test: {
      ...base.test,
      projects: [
        {
          extends: true,
          test: {
            name: 'mutation-unit',
            include: ['test/**/*.test.ts'],
            tagsFilter: ['boundary/unit'],
          },
        },
      ],
      maxWorkers: 2,
      fileParallelism: true,
      coverage: { enabled: false },
      env: {
        // Define every loadConfig input before dotenv can load ambient values.
        DOTENV_KEY: '',
        NODE_ENV: 'test',
        PORT: '3006',
        S3_ENDPOINT: 'http://127.0.0.1:9000',
        S3_ACCESS_KEY_ID: 'mutation',
        S3_SECRET_ACCESS_KEY: 'mutation',
        S3_BUCKET: 'wallpapers',
        S3_REGION: 'us-east-1',
        NATS_URL: 'nats://127.0.0.1:4222',
        NATS_STREAM: 'WALLPAPER',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318',
        OTEL_SERVICE_NAME: 'variant-generator-mutation',
        JPEG_QUALITY: '90',
        WEBP_QUALITY: '90',
        PNG_COMPRESSION_LEVEL: '6',
      },
    },
  },
  { source: true }
);
