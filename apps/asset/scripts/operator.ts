import { assetBrokerTransport } from '../src/adapters/nats/index.js';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { config as loadEnv } from 'dotenv';
import { Effect, ManagedRuntime } from 'effect';
import { connect, type NatsConnection } from 'nats';
import { AssetCommandResultSchema, CreateAssetSchema } from '@wallpaperdb/events/schemas';
import { readAuthority } from '../src/authority.js';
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
import { sourcePostgresLayer } from '../src/adapters/sources/index.js';
import { SourceAcceptanceOutbox } from '../src/capabilities/sources/index.js';
import { ResultOutbox } from '../src/capabilities/lifecycle/index.js';
import { CleanupStore } from '../src/capabilities/cleanup/index.js';
import { cleanupPostgresLayer } from '../src/adapters/cleanup/index.js';
import { AnnouncementOutbox } from '../src/capabilities/announcements/index.js';
import { announcementPostgresLayer } from '../src/adapters/announcements/index.js';
import { InspectionStore } from '../src/capabilities/inspection/index.js';
import { inspectionPostgresLayer } from '../src/adapters/inspection/index.js';
import { openHdrToolchain } from '../src/adapters/native/index.js';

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
    ].includes(mode ?? '')
  )
    throw new Error(
      'Select bootstrap, provision, activate, create, quarantine, recover, recover-result, recover-source-confirmation, recover-cleanup, recover-inspection or recover-capabilities'
    );
  const authority = readAuthority(
    values['authority-file'] ?? process.env.ASSET_AUTHORITY_FILE ?? './.authority.json'
  );
  const url = values.url ?? process.env.NATS_URL;
  const databaseUrl = process.env.DATABASE_URL;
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
