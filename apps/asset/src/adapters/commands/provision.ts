import {
  CONTRIBUTOR_ERASED_SUBJECT,
  CONTRIBUTOR_ERASURE_COMMANDS_CONSUMER,
  CONTRIBUTOR_ERASURE_RESULTS_CONSUMER,
  CONTRIBUTOR_ERASURE_STREAM,
  CONTRIBUTOR_ERASURE_USER_INBOX,
  CONTRIBUTOR_ERASURE_WALLPAPER_INBOX,
  ERASE_CONTRIBUTOR_SUBJECT,
  ERASURE_LEDGER_RETENTION_MS,
  ERASURE_LEDGER_STREAM,
  ERASURE_LEDGER_SUBJECT,
  ERASURE_LEDGER_USER_INBOX,
} from '@wallpaperdb/events/schemas';
import { Data } from 'effect';
import {
  AckPolicy,
  DiscardPolicy,
  RetentionPolicy,
  StorageType,
  type NatsConnection,
  type JetStreamManager,
  type StreamConfig,
  type ConsumerConfig,
} from 'nats';
import type { Authority } from '../../authority.js';
import { commandRoutes } from './transport.js';

class BrokerProvisioningError extends Data.TaggedError('BrokerProvisioningError')<{
  readonly message: string;
}> {}

const commands = 'ASSET_COMMANDS';
const results = 'ASSET_RESULTS';
const ownInbox = (prefix: string) => `${prefix}.>`;
function permissions(publish: readonly string[], inbox: string) {
  return { publish: { allow: publish }, subscribe: { allow: [ownInbox(inbox)] } };
}
const consumerOperations = (stream: string, consumer: string) => [
  `$JS.API.CONSUMER.INFO.${stream}.${consumer}`,
  `$JS.API.CONSUMER.MSG.NEXT.${stream}.${consumer}`,
  `$JS.ACK.${stream}.${consumer}.>`,
  `$JS.ACK.*.*.${stream}.${consumer}.>`,
];
/** No account imports/exports exist. Caller-chosen JetStream reply subjects can
 * bypass publish ACLs within an account, so each application has its own account. */
export function renderBrokerConfiguration(authority: Authority): string {
  const accounts = Object.fromEntries(
    Object.values(authority.applications).map((application) => {
      const servicePermissions = [
        '$JS.API.INFO',
        ...[commands, results, 'ASSET_QUARANTINE', 'ASSET_OPERATIONS'].map(
          (stream) => `$JS.API.STREAM.INFO.${stream}`
        ),
        ...consumerOperations(commands, `commands_${application.id}`),
        ...consumerOperations('ASSET_OPERATIONS', 'operator_notifications'),
        `$JS.API.CONSUMER.INFO.${results}.${application.resultConsumer}`,
        application.resultSubject,
        'asset.quarantine',
        'asset.operator.notifications',
      ];
      const users = [
        { user: application.operatorUser, password: authority.broker.operator.password },
        {
          user: application.serviceUser,
          password: authority.broker.service.password,
          permissions: permissions(servicePermissions, '_ASSET_INBOX.service'),
        },
        ...application.credentials.map((credential) => ({
          user: credential.user,
          password: credential.password,
          permissions: permissions(
            [
              ...commandRoutes(application)
                .filter(({ operation }) => application.allowedOperations.includes(operation))
                .map(({ subject }) => subject),
              '$JS.API.INFO',
              ...consumerOperations(results, application.resultConsumer),
            ],
            application.inboxPrefix
          ),
        })),
      ];
      return [application.account, { jetstream: 'enabled', users }];
    })
  );
  const erasurePermissions = (subject: string, consumer: string, inbox: string) =>
    permissions(
      ['$JS.API.INFO', subject, ...consumerOperations(CONTRIBUTOR_ERASURE_STREAM, consumer)],
      inbox
    );
  const { operator, user, wallpaper } = authority.contributorErasure;
  const ledger = authority.erasureLedger;
  return JSON.stringify({
    port: 4222,
    http: 8222,
    jetstream: { store_dir: '/data' },
    no_auth_user: 'legacy',
    accounts: {
      LEGACY: { jetstream: 'enabled', users: [{ user: 'legacy', password: '' }] },
      ...accounts,
      // One account for both sides: a forged message could only reach the side that forged it.
      CONTRIBUTOR_ERASURE: {
        jetstream: 'enabled',
        users: [
          { user: operator.user, password: operator.password },
          {
            user: user.user,
            password: user.password,
            permissions: erasurePermissions(
              ERASE_CONTRIBUTOR_SUBJECT,
              CONTRIBUTOR_ERASURE_RESULTS_CONSUMER,
              CONTRIBUTOR_ERASURE_USER_INBOX
            ),
          },
          {
            user: wallpaper.user,
            password: wallpaper.password,
            permissions: erasurePermissions(
              CONTRIBUTOR_ERASED_SUBJECT,
              CONTRIBUTOR_ERASURE_COMMANDS_CONSUMER,
              CONTRIBUTOR_ERASURE_WALLPAPER_INBOX
            ),
          },
        ],
      },
      ERASURE_LEDGER: {
        jetstream: 'enabled',
        users: [
          { user: ledger.operator.user, password: ledger.operator.password },
          {
            user: ledger.user.user,
            password: ledger.user.password,
            // User can add and read entries, but never change or remove one.
            permissions: permissions(
              [
                ERASURE_LEDGER_SUBJECT,
                `$JS.API.STREAM.INFO.${ERASURE_LEDGER_STREAM}`,
                `$JS.API.STREAM.MSG.GET.${ERASURE_LEDGER_STREAM}`,
              ],
              ERASURE_LEDGER_USER_INBOX
            ),
          },
        ],
      },
    },
  });
}

function missingBrokerResource(error: unknown): null {
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === '404')
    return null;
  throw error;
}

const days = (count: number) => count * 24 * 60 * 60 * 1_000_000_000;

/** Limits a stream created before the limit existed, and keeps an age an operator raised to protect
 * unacknowledged work during a long outage. */
const retainedAge = (existing: number, limit: number) => (existing === 0 ? limit : existing);

async function ensureProtectedStream(
  manager: JetStreamManager,
  config: Partial<StreamConfig> & Pick<StreamConfig, 'name' | 'max_age'>
): Promise<void> {
  const { name } = config;
  const existing = await manager.streams.info(name).catch(missingBrokerResource);
  if (!existing) await manager.streams.add(config);
  else {
    if (
      existing.config.storage !== StorageType.File ||
      existing.config.retention !== RetentionPolicy.Limits ||
      existing.config.discard !== DiscardPolicy.New ||
      retainedAge(existing.config.max_age, config.max_age) < config.max_age ||
      existing.config.subject_transform ||
      existing.config.sources?.length ||
      existing.config.mirror
    )
      throw new BrokerProvisioningError({
        message: `Unsafe protected stream configuration: ${name}`,
      });
    await manager.streams.update(name, {
      ...config,
      max_age: retainedAge(existing.config.max_age, config.max_age),
    });
  }
}

async function ensureProtectedConsumer(
  manager: JetStreamManager,
  stream: string,
  config: Partial<ConsumerConfig> &
    Required<Pick<ConsumerConfig, 'durable_name' | 'filter_subject'>>
): Promise<void> {
  const { durable_name: durable, filter_subject: subject } = config;
  const existing = await manager.consumers.info(stream, durable).catch(missingBrokerResource);
  if (!existing) await manager.consumers.add(stream, config);
  else if (
    existing.config.filter_subject !== subject ||
    existing.config.ack_policy !== AckPolicy.Explicit ||
    existing.config.deliver_subject ||
    existing.config.filter_subjects?.length ||
    existing.config.max_deliver !== -1
  )
    throw new BrokerProvisioningError({
      message: `Unsafe protected consumer: ${stream}/${durable}`,
    });
}

/** Trusted bootstrap credentials own stream/consumer setup. Runtime credentials
 * cannot create, update or redirect them. The age limit also evicts unacknowledged work. */
export async function provisionAssetBroker(
  connection: NatsConnection,
  authority: Authority,
  applicationId: string
): Promise<void> {
  const application = Object.hasOwn(authority.applications, applicationId)
    ? authority.applications[applicationId]
    : undefined;
  if (!application)
    throw new BrokerProvisioningError({ message: 'Unknown configured application' });
  const manager = await connection.jetstreamManager();
  for (const [name, subjects] of [
    [commands, commandRoutes(application).map(({ subject }) => subject)],
    [results, [application.resultSubject]],
    ['ASSET_QUARANTINE', ['asset.quarantine']],
    ['ASSET_OPERATIONS', ['asset.operator.notifications']],
  ] as const) {
    const config = {
      name,
      subjects: [...subjects],
      storage: StorageType.File,
      retention: RetentionPolicy.Limits,
      discard: DiscardPolicy.New,
      max_age: days(name === 'ASSET_QUARANTINE' ? 14 : 7),
      max_msgs: authority.broker.streams[name].maxMessages,
      max_bytes: authority.broker.streams[name].maxBytes,
      // JetStream counts protocol headers as well as the bounded command body.
      max_msg_size: name === 'ASSET_QUARANTINE' ? 65536 : name === commands ? 16384 + 1024 : 16384,
      duplicate_window: 120_000_000_000,
    };
    await ensureProtectedStream(manager, config);
  }
  for (const [stream, durable, subject] of [
    [commands, `commands_${application.id}`, `asset.commands.${application.id}.*`],
    [results, application.resultConsumer, application.resultSubject],
  ] as const) {
    const config = {
      durable_name: durable,
      filter_subject: subject,
      ack_policy: AckPolicy.Explicit,
      max_deliver: -1,
      ack_wait: 30_000_000_000,
      max_ack_pending: authority.broker.maxAckPending,
      max_batch: 1,
      max_expires: 30_000_000_000,
    };
    await ensureProtectedConsumer(manager, stream, config);
  }
  const operatorConsumer = 'operator_notifications';
  const existing = await manager.consumers
    .info('ASSET_OPERATIONS', operatorConsumer)
    .catch(missingBrokerResource);
  if (!existing)
    await manager.consumers.add('ASSET_OPERATIONS', {
      durable_name: operatorConsumer,
      filter_subject: 'asset.operator.notifications',
      ack_policy: AckPolicy.Explicit,
      max_deliver: -1,
    });
}

/** Creates the stream between User and Wallpaper and a consumer for each. A command that
 * Wallpaper hasn't handled within the age limit is lost, so User repeats it until the result
 * arrives. */
export async function provisionContributorErasure(
  connection: NatsConnection,
  { broker }: Authority
): Promise<void> {
  const manager = await connection.jetstreamManager();
  await ensureProtectedStream(manager, {
    name: CONTRIBUTOR_ERASURE_STREAM,
    subjects: [ERASE_CONTRIBUTOR_SUBJECT, CONTRIBUTOR_ERASED_SUBJECT],
    storage: StorageType.File,
    retention: RetentionPolicy.Limits,
    discard: DiscardPolicy.New,
    max_age: days(7),
    max_msgs: 10_000,
    max_bytes: 16 * 1024 * 1024,
    max_msg_size: 16384,
    duplicate_window: 120_000_000_000,
  });
  for (const [durable_name, filter_subject] of [
    [CONTRIBUTOR_ERASURE_COMMANDS_CONSUMER, ERASE_CONTRIBUTOR_SUBJECT],
    [CONTRIBUTOR_ERASURE_RESULTS_CONSUMER, CONTRIBUTOR_ERASED_SUBJECT],
  ] as const)
    await ensureProtectedConsumer(manager, CONTRIBUTOR_ERASURE_STREAM, {
      durable_name,
      filter_subject,
      ack_policy: AckPolicy.Explicit,
      max_deliver: -1,
      ack_wait: 30_000_000_000,
      max_ack_pending: broker.maxAckPending,
      max_batch: 1,
      max_expires: 30_000_000_000,
    });
}

/** Creates the stream that a replay after a restore reads. A shorter age limit has already lost
 * entries and a longer one keeps Profile IDs too long, so neither is accepted. */
export async function provisionErasureLedger(connection: NatsConnection): Promise<void> {
  const manager = await connection.jetstreamManager();
  const config = {
    name: ERASURE_LEDGER_STREAM,
    subjects: [ERASURE_LEDGER_SUBJECT],
    storage: StorageType.File,
    retention: RetentionPolicy.Limits,
    discard: DiscardPolicy.New,
    max_age: ERASURE_LEDGER_RETENTION_MS * 1_000_000,
    max_bytes: 64 * 1024 * 1024,
    max_msg_size: 1024,
    deny_delete: true,
    deny_purge: true,
  };
  const existing = await manager.streams.info(config.name).catch(missingBrokerResource);
  if (
    existing &&
    (existing.config.max_age !== config.max_age ||
      !existing.config.deny_delete ||
      !existing.config.deny_purge)
  )
    throw new BrokerProvisioningError({ message: 'Unsafe erasure ledger configuration' });
  await ensureProtectedStream(manager, config);
}
