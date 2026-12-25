import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { functionalDetailTests } from './helpers/tags.js';

it(
  'refuses to start with a configured HDR toolchain that is not the qualified build',
  functionalDetailTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'asset-other-toolchain-'));
    try {
      await writeFile(join(directory, 'revision'), 'hdr-toolchain-0\n');
      await expect(
        createApp({
          nodeEnv: 'test',
          port: 0,
          maxResizeWidth: 7680,
          maxResizeHeight: 4320,
          databaseUrl: 'postgres://unused@127.0.0.1:1/unused',
          s3Endpoint: 'http://127.0.0.1:1',
          s3Region: 'us-east-1',
          s3Bucket: 'wallpapers',
          profilePictureBucket: 'profile-pictures',
          s3AccessKeyId: 'unused',
          s3SecretAccessKey: 'unused',
          natsUrl: 'nats://127.0.0.1:1',
          natsStream: 'WALLPAPER',
          assetStream: 'ASSET',
          otelServiceName: 'hdr-toolchain-startup',
          hdrToolchainDir: directory,
        })
      ).rejects.toThrow(`${directory} does not hold the qualified`);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);
