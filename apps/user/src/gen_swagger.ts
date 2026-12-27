import { writeFile } from 'node:fs/promises';
import { Effect, Layer } from 'effect';
import { AccessExports } from './capabilities/access-export/index.js';
import { AvailabilityProbe, availabilityLayer } from './capabilities/availability/index.js';
import { Erasures } from './capabilities/erasure/index.js';
import { AttachmentHealth, PictureAttachments } from './capabilities/picture-attachments/index.js';
import { Profiles } from './capabilities/profile/index.js';
import { createHttpApp, registerAttachmentHttp } from './http/index.js';

const unavailable = () => Effect.die('Schema generation does not execute commands');
const services = Layer.mergeAll(
  availabilityLayer.pipe(
    Layer.provide(
      Layer.succeed(AvailabilityProbe, {
        inspect: () =>
          Effect.succeed({ database: false, nats: false, otel: false, workers: false }),
      })
    )
  ),
  Layer.succeed(Profiles, {
    ensure: unavailable,
    updateDetails: unavailable,
    changeHandle: unavailable,
    reactivateAlias: unavailable,
    scheduleAliasExpiry: unavailable,
    expireAliasImmediately: unavailable,
    expireDueAlias: unavailable,
    removePicture: unavailable,
    listPublic: unavailable,
  }),
  Layer.succeed(Erasures, {
    request: unavailable,
    identityDeleted: unavailable,
    receipt: unavailable,
    recordDue: unavailable,
    deleteIdentities: unavailable,
    sendDue: unavailable,
    confirmed: unavailable,
    refused: unavailable,
    removeExpired: unavailable,
    replay: unavailable,
  }),
  Layer.succeed(AccessExports, { export: unavailable })
);
const app = await createHttpApp({ nodeEnv: 'test', port: 3009 }, services, {
  configure: (app) =>
    registerAttachmentHttp(
      app,
      Layer.merge(
        Layer.succeed(AttachmentHealth, { check: unavailable }),
        Layer.succeed(PictureAttachments, {
          begin: unavailable,
          beginImport: unavailable,
          get: unavailable,
          expectSource: unavailable,
          cancel: unavailable,
          assetResult: unavailable,
          sourceAccepted: unavailable,
        })
      )
    ),
});
try {
  await app.ready();
  await writeFile('swagger.json', JSON.stringify(app.swagger(), null, 2));
} finally {
  await app.close();
}
