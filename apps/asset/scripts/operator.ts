import { assetBrokerTransport } from '../src/adapters/nats/index.js';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { config as loadEnv } from 'dotenv';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { connect, type NatsConnection } from 'nats';
import { AssetCommandResultSchema, CreateAssetSchema } from '@wallpaperdb/events/schemas';
import { type Authority, readAuthority } from '../src/authority.js';
import { storageSettings } from '../src/config.js';
import {
  activateLifecycle,
  initializeLifecycle,
  lifecyclePostgresLayer,
} from '../src/adapters/lifecycle/index.js';
import {
  provisionAssetBroker,
  provisionContributorErasure,
  provisionErasureLedger,
  recoverQuarantine,
} from '../src/adapters/commands/index.js';
import { sourcePostgresLayer, sourceStorageLayer } from '../src/adapters/sources/index.js';
import { nativeWorkLayer, openHdrToolchain } from '../src/adapters/native/index.js';
import {
  reconciliationPostgresLayer,
  storedFilesLayer,
} from '../src/adapters/reconciliation/index.js';
import { Reconciliation, reconciliationLayer } from '../src/capabilities/reconciliation/index.js';
import { measuredAssets, reconciliationReport } from './reconciliation-report.js';
import { SourceAcceptanceOutbox } from '../src/capabilities/sources/index.js';
import { ResultOutbox } from '../src/capabilities/lifecycle/index.js';
import { cleanupLayer, CleanupStore } from '../src/capabilities/cleanup/index.js';
import { cleanupLeaseMs, cleanupPostgresLayer } from '../src/adapters/cleanup/index.js';
import { AnnouncementOutbox } from '../src/capabilities/announcements/index.js';
import { announcementPostgresLayer } from '../src/adapters/announcements/index.js';
import { InspectionStore } from '../src/capabilities/inspection/index.js';
import { inspectionPostgresLayer } from '../src/adapters/inspection/index.js';

async function usingConnection<A>(
  url: string,
  user: string,
  pass: string,
  inboxPrefix: string,
  run: (connection: NatsConnection) => Promise<A>
) {
  const connection = await connect({
    ...assetBrokerTransport(url),
    user,
    pass,
    inboxPrefix,
    timeout: 5000,
  });
  try {
    return await run(connection);
  } finally {
    await connection.close();
  }
}
/** Reads the same storage settings as the service. */
async function usingReconciliation<A>(
  databaseUrl: string,
  authority: Authority,
  use: (reconciliation: Reconciliation['Service']) => Effect.Effect<A, unknown>
) {
  const { endpoint, accessKeyId, secretAccessKey, ...location } = storageSettings();
  if (!endpoint || !accessKeyId || !secretAccessKey) throw new Error('S3 settings required');
  const storage = { endpoint, accessKeyId, secretAccessKey, ...location };
  const bytes = sourceStorageLayer({ ...storage, ...authority.sourceOperations }).pipe(
    Layer.provide(nativeWorkLayer())
  );
  const cleanup = cleanupLayer.pipe(
    Layer.provide(
      cleanupPostgresLayer({
        databaseUrl,
        ...authority.delivery,
        leaseMs: cleanupLeaseMs(authority.sourceOperations.reclamationTimeoutMs),
      })
    )
  );
  const runtime = ManagedRuntime.make(
    reconciliationLayer.pipe(
      Layer.provide(cleanup),
      Layer.provide(
        Layer.mergeAll(
          bytes,
          storedFilesLayer(storage),
          reconciliationPostgresLayer({ databaseUrl })
        )
      )
    )
  );
  try {
    return await runtime.runPromise(Reconciliation.use(use));
  } finally {
    await runtime.dispose();
  }
}
export async function runOperator(args: readonly string[]) {
  loadEnv();
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      url: { type: 'string' },
      application: { type: 'string' },
      sequence: { type: 'string' },
      id: { type: 'string' },
      'command-id': { type: 'string' },
      'owner-subject': { type: 'string' },
      reference: { type: 'string' },
      'asset-type': { type: 'string' },
      'authority-file': { type: 'string' },
      invalidate: { type: 'boolean' },
      report: { type: 'string' },
      measured: { type: 'string' },
    },
  });
  const mode = positionals[0];
  if (
    positionals.length !== 1 ||
    ![
      'bootstrap',
      'provision',
      'activate',
      'create',
      'quarantine',
      'recover',
      'recover-result',
      'recover-source-confirmation',
      'recover-cleanup',
      'recover-inspection',
      'recover-capabilities',
      'reconcile',
      'purge-unowned',
      'ended-assets',
    ].includes(mode ?? '')
  )
    throw new Error(
      'Select bootstrap, provision, activate, create, quarantine, recover, recover-result, recover-source-confirmation, recover-cleanup, recover-inspection, recover-capabilities, reconcile, purge-unowned or ended-assets'
    );
  const authority = readAuthority(
    values['authority-file'] ?? process.env.ASSET_AUTHORITY_FILE ?? './.authority.json'
  );
  const url = values.url ?? process.env.NATS_URL;
  const databaseUrl = process.env.DATABASE_URL;
  if (mode === 'reconcile') {
    if (!databaseUrl || !values.report)
      throw new Error('DATABASE_URL and a path for the report required');
    const outcome = await usingReconciliation(databaseUrl, authority, (service) => service.run());
    if (outcome._tag !== 'Reconciled') {
      process.exitCode = 1;
      return outcome;
    }
    const { _tag, reclaimed, waiting, ...files } = outcome;
    await reconciliationReport.write(values.report, files);
    return {
      _tag,
      reclaimed,
      waiting,
      unowned: files.unowned.length,
      unrecorded: files.unrecorded.length,
    };
  }
  if (mode === 'purge-unowned') {
    if (!databaseUrl || !values.report)
      throw new Error('DATABASE_URL and the report of a reconciliation required');
    const { unowned } = await reconciliationReport.read(values.report);
    return usingReconciliation(databaseUrl, authority, (service) => service.purgeUnowned(unowned));
  }
  if (mode === 'ended-assets') {
    if (!databaseUrl || !values.measured)
      throw new Error('DATABASE_URL and the Assets that Color Extractor measured required');
    const { measured } = await measuredAssets(values.measured);
    return {
      owner: 'asset',
      ended: await usingReconciliation(databaseUrl, authority, (service) =>
        service.ended(measured)
      ),
    };
  }
  if (mode === 'recover-cleanup') {
    if (!databaseUrl || !values.id || !/^(candidate|source):[A-Za-z0-9_-]{1,128}$/.test(values.id))
      throw new Error('DATABASE_URL and exact cleanup responsibility ID required');
    const id = values.id;
    const runtime = ManagedRuntime.make(
      cleanupPostgresLayer({ databaseUrl, ...authority.delivery, leaseMs: 30000 })
    );
    try {
      return {
        recovered: await runtime.runPromise(CleanupStore.use((store) => store.recover(id))),
      };
    } finally {
      await runtime.dispose();
    }
  }
  if (mode === 'recover-inspection') {
    if (!databaseUrl || !values.id || !/^[A-Za-z0-9_-]{1,128}$/.test(values.id))
      throw new Error('DATABASE_URL and exact Source ID required');
    const id = values.id;
    const invalidate = values.invalidate === true;
    const hdrToolchainDir = process.env.ASSET_HDR_TOOLCHAIN_DIR;
    if (
      invalidate &&
      (hdrToolchainDir === undefined ||
        (hdrToolchainDir !== '' && !(await openHdrToolchain(hdrToolchainDir))))
    )
      throw new Error(
        "Invalidation announces capabilities: set ASSET_HDR_TOOLCHAIN_DIR to the service's toolchain, or leave it empty if the service has none"
      );
    const runtime = ManagedRuntime.make(
      inspectionPostgresLayer({
        databaseUrl,
        ...authority.delivery,
        leaseMs: 30000,
        renditionLimits: authority.renditionProcessing,
        hdrToolchainDir,
      })
    );
    try {
      return {
        recovered: await runtime.runPromise(
          InspectionStore.use((store) => store.recover(id, { invalidate }))
        ),
      };
    } finally {
      await runtime.dispose();
    }
  }
  if (mode === 'recover-capabilities') {
    if (!databaseUrl || !values.id || !/^capabilities_[a-f0-9-]{36}$/.test(values.id))
      throw new Error('DATABASE_URL and exact capability announcement ID required');
    const id = values.id;
    const runtime = ManagedRuntime.make(announcementPostgresLayer({ databaseUrl }));
    try {
      return {
        recovered: await runtime.runPromise(AnnouncementOutbox.use((outbox) => outbox.recover(id))),
      };
    } finally {
      await runtime.dispose();
    }
  }
  if (mode === 'bootstrap' || mode === 'provision') {
    if (!url) throw new Error('NATS_URL required');
    for (const application of Object.values(authority.applications))
      await usingConnection(
        url,
        application.operatorUser,
        authority.broker.operator.password,
        '_ASSET_INBOX.operator',
        (connection) => provisionAssetBroker(connection, authority, application.id)
      );
    const { operator } = authority.contributorErasure;
    await usingConnection(
      url,
      operator.user,
      operator.password,
      '_CONTRIBUTOR_ERASURE_INBOX.operator',
      (connection) => provisionContributorErasure(connection, authority)
    );
    const ledger = authority.erasureLedger;
    await usingConnection(
      ledger.natsUrl ?? url,
      ledger.operator.user,
      ledger.operator.password,
      '_ERASURE_LEDGER_INBOX.operator',
      provisionErasureLedger
    );
    if (mode === 'bootstrap') {
      if (!databaseUrl) throw new Error('DATABASE_URL required');
      await Effect.runPromise(initializeLifecycle(databaseUrl, authority));
    }
    return {
      outcome: mode === 'bootstrap' ? 'initialized' : 'provisioned',
      configuration: authority.identity,
    };
  }
  if (mode === 'activate') {
    if (!databaseUrl) throw new Error('DATABASE_URL required');
    await Effect.runPromise(activateLifecycle(databaseUrl, authority));
    return { outcome: 'activated', configuration: authority.identity };
  }
  if (mode === 'recover-source-confirmation') {
    if (!databaseUrl || !values.id || !/^source-accepted:source_[a-f0-9-]{36}$/.test(values.id))
      throw new Error('DATABASE_URL and Source confirmation occurrence ID required');
    const id = values.id;
    const runtime = ManagedRuntime.make(
      sourcePostgresLayer({ databaseUrl, ...authority.delivery, leaseMs: 30000 })
    );
    try {
      return {
        recovered: await runtime.runPromise(
          SourceAcceptanceOutbox.use((outbox) => outbox.recover(id))
        ),
      };
    } finally {
      await runtime.dispose();
    }
  }
  if (mode === 'recover-result') {
    if (!databaseUrl || !values.id || !/^[a-f0-9]{64}$/.test(values.id))
      throw new Error('DATABASE_URL and result occurrence ID required');
    const id = values.id;
    const runtime = ManagedRuntime.make(
      lifecyclePostgresLayer({
        databaseUrl,
        revision: authority.identity,
        ...authority.delivery,
        leaseMs: 30000,
      })
    );
    try {
      return {
        recovered: await runtime.runPromise(ResultOutbox.use((outbox) => outbox.recover(id))),
      };
    } finally {
      await runtime.dispose();
    }
  }
  const application =
    values.application && Object.hasOwn(authority.applications, values.application)
      ? authority.applications[values.application]
      : undefined;
  if (!application || !url) throw new Error('A configured application and NATS_URL required');
  if (mode === 'create') {
    const credential = application.credentials[0];
    if (!credential) throw new Error('Application credential required');
    const data = CreateAssetSchema.parse({
      commandId: values['command-id'],
      applicationReference: values.reference ?? '',
      ownerSubject: values['owner-subject'],
      assetType: values['asset-type'],
    });
    return usingConnection(
      url,
      credential.user,
      credential.password,
      application.inboxPrefix,
      async (connection) => {
        const results = await connection
          .jetstream()
          .consumers.get('ASSET_RESULTS', application.resultConsumer);
        await connection.jetstream().publish(
          application.createSubject,
          JSON.stringify({
            specversion: '1.0',
            id: randomUUID(),
            source: `https://wallpaperdb/applications/${application.id}`,
            type: 'asset.command.create',
            time: new Date().toISOString(),
            datacontenttype: 'application/json',
            data,
          }),
          { timeout: 5000 }
        );
        const deadline = Date.now() + 10000;
        while (Date.now() < deadline) {
          const message = await results.next({ expires: 5000 });
          if (!message) continue;
          const envelope = message.json<{ type: string; data: unknown }>();
          if (envelope.type !== 'asset.command.result') {
            message.nak(1000);
            continue;
          }
          const result = AssetCommandResultSchema.parse(envelope.data);
          if (result.commandId === data.commandId) {
            message.ack();
            await connection.flush();
            return result;
          }
          message.nak(1000);
        }
        throw new Error('Creation remains durable; result not observed within the CLI deadline');
      }
    );
  }
  return usingConnection(
    url,
    application.operatorUser,
    authority.broker.operator.password,
    '_ASSET_INBOX.operator',
    async (connection) => {
      if (mode === 'recover') {
        const result = await recoverQuarantine(
          connection,
          authority,
          application.id,
          Number(values.sequence)
        );
        return { recovered: true, sequence: result.seq };
      }
      const manager = await connection.jetstreamManager();
      const info = await manager.streams.info('ASSET_QUARANTINE');
      const records: unknown[] = [];
      for (
        let sequence = Math.max(info.state.first_seq, info.state.last_seq - 19);
        sequence <= info.state.last_seq && info.state.messages;
        sequence++
      ) {
        const record = await manager.streams.getMessage('ASSET_QUARANTINE', { seq: sequence });
        const event = record.json<{
          id: string;
          type: string;
          time: string;
          data: { subject: string; reason: string };
        }>();
        records.push({
          sequence,
          id: event.id,
          type: event.type,
          time: event.time,
          subject: event.data.subject,
          reason: event.data.reason,
        });
      }
      return { records };
    }
  );
}
if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  runOperator(process.argv.slice(2)).then(
    (result) => process.stdout.write(`${JSON.stringify(result)}\n`),
    () => {
      process.stderr.write(
        'Asset operator action failed. Check configuration and service diagnostics.\n'
      );
      process.exitCode = 1;
    }
  );
}
