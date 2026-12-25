import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  GetBucketLifecycleConfigurationCommand,
  GetBucketVersioningCommand,
  PutBucketLifecycleConfigurationCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDefaultTesterBuilder, DockerTesterBuilder, S3TesterBuilder } from '../src/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const script = new URL(
  import.meta.url.includes('/dist/')
    ? '../../../../../infra/seaweedfs/maintain.sh'
    : '../../../infra/seaweedfs/maintain.sh',
  import.meta.url
);
const Tester = createDefaultTesterBuilder().with(DockerTesterBuilder).with(S3TesterBuilder).build();

/** The script that Compose runs, against a real SeaweedFS. */
describe('SeaweedFS maintenance', drivenAdapterIntegrationTests, () => {
  const tester = new Tester().withS3().withS3Bucket('first').withS3Bucket('second');
  beforeAll(async () => {
    await tester.setup();
    await tester
      .getS3()
      .container.copyFilesToContainer([
        { source: fileURLToPath(script), target: '/maintain.sh', mode: 0o755 },
      ]);
  }, 60_000);
  afterAll(() => tester.destroy());

  const maintain = (task: string, master = 'localhost:9333') => {
    const { accessKey, secretKey } = tester.getS3().options;
    return tester.getS3().container.exec(['/maintain.sh', task], {
      env: {
        AWS_ACCESS_KEY_ID: accessKey,
        AWS_SECRET_ACCESS_KEY: secretKey,
        S3_BUCKET: 'first,second',
        S3_URL: 'http://localhost:9000',
        SEAWEEDFS_MASTER: master,
      },
    });
  };
  const storedBytes = async () => {
    const { output } = await tester
      .getS3()
      .container.exec(['sh', '-c', "find /data -name '*.dat' -exec cat {} + | wc -c"]);
    return Number(output);
  };

  it('sets both rules on every bucket and replaces a rule that deletes live files', async () => {
    const client = tester.s3.getS3Client();
    await client.send(
      new PutBucketLifecycleConfigurationCommand({
        Bucket: 'first',
        LifecycleConfiguration: {
          Rules: [
            { ID: 'live', Status: 'Enabled', Filter: { Prefix: '' }, Expiration: { Days: 14 } },
          ],
        },
      })
    );
    expect((await maintain('lifecycle')).exitCode).toBe(0);
    for (const Bucket of ['first', 'second']) {
      const { Rules } = await client.send(new GetBucketLifecycleConfigurationCommand({ Bucket }));
      expect(Rules?.map(({ Status }) => Status)).toEqual(Rules?.map(() => 'Enabled'));
      expect(Rules?.flatMap((rule) => rule.NoncurrentVersionExpiration ?? [])).toEqual([
        { NoncurrentDays: 6 },
      ]);
      // Days would delete live files, because the buckets have no versions.
      expect(Rules?.flatMap((rule) => rule.Expiration ?? [])).toEqual([
        { ExpiredObjectDeleteMarker: true },
      ]);
      const { Status } = await client.send(new GetBucketVersioningCommand({ Bucket }));
      expect(Status).not.toBe('Enabled');
    }
  });

  it('frees the disk space of a few erased bytes among many live ones', async () => {
    const put = (Key: string, Body: Uint8Array) =>
      tester.s3.getS3Client().send(new PutObjectCommand({ Bucket: 'first', Key, Body }));
    const live = randomBytes(8_000_000);
    await put('live', live);
    await put('erased', randomBytes(1_000_000));
    // Asset replaces an erased file by an empty one.
    await put('erased', new Uint8Array());
    expect(await storedBytes()).toBeGreaterThan(9_000_000);
    expect(await maintain('vacuum')).toMatchObject({ exitCode: 0 });
    const remaining = await storedBytes();
    expect(remaining).toBeGreaterThanOrEqual(live.length);
    expect(remaining).toBeLessThan(live.length + 100_000);
    expect(await tester.s3.objectExists('first', 'live')).toBe(true);
  });

  it('frees one small erased file in a large volume', async () => {
    const put = (Key: string, Body: Uint8Array | string) =>
      tester.s3.getS3Client().send(new PutObjectCommand({ Bucket: 'second', Key, Body }));
    const holds = async () => {
      const search = "find /data -name '*.dat' -exec grep -lF erased-text {} +";
      return (await tester.getS3().container.exec(['sh', '-c', search])).output;
    };
    for (let index = 0; index < 60; index++) await put(`live-${index}`, randomBytes(4_000_000));
    await put('small', 'erased-text');
    expect(await holds()).toContain('.dat');
    await put('small', '');
    expect(await maintain('vacuum')).toMatchObject({ exitCode: 0 });
    expect(await holds()).toBe('');
  });

  it('fails when the server cannot be reached', async () => {
    expect((await maintain('vacuum', 'localhost:1')).exitCode).not.toBe(0);
  });
});
