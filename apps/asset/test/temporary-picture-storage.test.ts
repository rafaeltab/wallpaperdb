import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  S3TesterBuilder,
} from '@wallpaperdb/test-utils';
import { ManagedRuntime } from 'effect';
import { afterAll, beforeAll } from 'vitest';
import { SourceBytes, TemporaryPictureBytes } from '../src/capabilities/sources/index.js';
import { temporaryPictureBytesContract } from './contracts/temporary-picture-bytes.js';
import { limitedSourceStorage } from './fixtures/native.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const bucket = 'temporary-picture-storage';
const Tester = createDefaultTesterBuilder().with(DockerTesterBuilder).with(S3TesterBuilder).build();
const tester = new Tester().withS3().withS3Bucket(bucket);
beforeAll(() => tester.setup(), 60000);
afterAll(() => tester.destroy());

temporaryPictureBytesContract(drivenAdapterIntegrationTests, async () => {
  const s3 = tester.getS3();
  const runtime = ManagedRuntime.make(
    limitedSourceStorage({
      endpoint: s3.endpoints.fromHost,
      region: 'us-east-1',
      accessKeyId: s3.options.accessKey,
      secretAccessKey: s3.options.secretKey,
      bucket,
    })
  );
  return {
    sources: await runtime.runPromise(SourceBytes),
    temporary: await runtime.runPromise(TemporaryPictureBytes),
    close: () => runtime.dispose(),
  };
});
