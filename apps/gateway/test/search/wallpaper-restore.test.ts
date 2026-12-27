import {
  CONTRIBUTOR_ERASED_SUBJECT,
  CONTRIBUTOR_ERASURE_STREAM,
  ContributorErasedSchema,
  ERASE_CONTRIBUTOR_SUBJECT,
} from '@wallpaperdb/events/schemas';
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  PostgresTesterBuilder,
} from '@wallpaperdb/test-utils';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gatewayDsl } from '../dsl/gateway.js';
import { openSearchDsl } from '../dsl/opensearch.js';
import { serveEmptyOwners } from '../helpers/empty-owners.js';
import { serviceCompositionTests } from '../helpers/tags.js';
import { startWallpaperApplication } from '../helpers/wallpaper-application.js';

const waiting = { timeout: 30_000 };
const PostgresTester = createDefaultTesterBuilder()
  .with(DockerTesterBuilder)
  .with(PostgresTesterBuilder)
  .build();

describe('Gateway filling a new index after a restore', serviceCompositionTests, () => {
  const stack = gatewayDsl.withRealAdapters({ app: false });
  const database = new PostgresTester().withPostgres();
  let others: Awaited<ReturnType<typeof serveEmptyOwners>>;
  let wallpaper: Awaited<ReturnType<typeof startWallpaperApplication>>;

  const startWallpaper = async () => {
    wallpaper = await startWallpaperApplication({
      databaseUrl: database.postgres.config.connectionStrings.fromHost,
      natsUrl: stack.nats.config.endpoints.fromHost,
      token: gatewayDsl.backfillToken,
    });
  };

  beforeAll(async () => {
    [others] = await Promise.all([serveEmptyOwners(), stack.setup(), database.setup()]);
    await startWallpaper();
  }, openSearchDsl.setupTimeout);

  afterAll(async () => {
    await wallpaper?.stop();
    await Promise.all([others?.close(), database.destroy(), stack.destroy()]);
  });

  async function inDatabase(program: string) {
    const { container, options } = database.postgres.config;
    const target = `-U ${options.username} -d ${options.database}`;
    const { exitCode, output } = await container.exec(['sh', '-c', `${program} ${target}`]);
    if (exitCode !== 0) throw new Error(output);
  }
  const backUp = () => inDatabase('pg_dump -Fc -f /tmp/backup');
  /** Its writers must be stopped. */
  const restore = () =>
    inDatabase('pg_restore --clean --if-exists --single-transaction /tmp/backup');

  const manager = async () => (await stack.nats.getConnection()).jetstreamManager();

  /** Sends the command that User sends for every erasure, with a new ID each time. */
  async function erase(contributorId: string) {
    const commandId = crypto.randomUUID();
    await stack.publishCloudEvent(
      'user',
      ERASE_CONTRIBUTOR_SUBJECT,
      `${commandId}:1`,
      { commandId, contributorId },
      new Date().toISOString()
    );
    const { streams } = await manager();
    let deletedWallpapers = 0;
    await expect
      .poll(async () => {
        const result = await streams
          .getMessage(CONTRIBUTOR_ERASURE_STREAM, { last_by_subj: CONTRIBUTOR_ERASED_SUBJECT })
          .catch(() => null);
        if (!result) return;
        const confirmed = ContributorErasedSchema.parse(result.json<{ data: unknown }>().data);
        deletedWallpapers = confirmed.deletedWallpapers;
        return confirmed.commandId;
      }, waiting)
      .toBe(commandId);
    await wallpaper.sendEvents();
    return deletedWallpapers;
  }

  /** What a Gateway version shows once its new index is ready and it has handled every event. */
  async function shownByNewIndex(projectionVersion: number, wallpaperIds: string[]) {
    const gateway = await stack.startGateway(
      stack.versionConfig(projectionVersion, `v${projectionVersion}`, {
        userServiceUrl: others.origin,
        colorExtractorServiceUrl: others.origin,
        assetPrivateUrl: others.origin,
        wallpaperServiceUrl: wallpaper.url,
      })
    );
    try {
      await gateway.expectEventuallyReady(waiting.timeout);
      const { consumers } = await manager();
      await expect
        .poll(async () => {
          const pages = await Promise.all(
            ['WALLPAPER', 'ASSET'].map((stream) => consumers.list(stream).next())
          );
          const own = pages.flat().filter(({ name }) => name.endsWith(`-v${projectionVersion}`));
          return {
            capabilities: own.some(({ name }) => name.includes('asset-capabilities')),
            unhandled: own.reduce((sum, info) => sum + info.num_pending + info.num_ack_pending, 0),
          };
        }, waiting)
        .toEqual({ capabilities: true, unhandled: 0 });
      const response = await gateway.query(`{
        searchWallpapers(first: 50) { edges { node { wallpaperId } } }
        ${wallpaperIds.map((id, at) => `w${at}: getWallpaper(wallpaperId: "${id}") { wallpaperId }`).join('\n')}
      }`);
      const { searchWallpapers, ...details } = response.body.data;
      const searched: string[] = searchWallpapers.edges.map(
        ({ node }: { node: { wallpaperId: string } }) => node.wallpaperId
      );
      return {
        searched: searched.sort(),
        details: wallpaperIds.filter((_, at) => details[`w${at}`] !== null).sort(),
      };
    } finally {
      await gateway.close();
    }
  }

  it('shows no Wallpaper of an erased User once their erasure is replayed', async () => {
    const [erased] = await wallpaper.publish('user_erased', 1);
    const [kept] = await wallpaper.publish('user_kept', 1);
    if (!erased || !kept) throw new Error('Expected both Wallpapers');
    const ids = [erased.wallpaperId, kept.wallpaperId];
    await backUp();
    expect(await erase('user_erased')).toBe(1);

    await wallpaper.stop();
    await restore();
    await startWallpaper();
    // The backup is older than the streams' age limit, so nothing in them tells of the erasure.
    const { streams } = await manager();
    await Promise.all(['WALLPAPER', 'ASSET'].map((stream) => streams.purge(stream)));
    for (const { assetId } of [erased, kept]) {
      await stack.publishCapabilities({
        assetId,
        revision: '1',
        eventId: `announced-${assetId}`,
        time: new Date().toISOString(),
      });
    }
    // Without the replay, the restored database brings the erased User's Wallpaper back.
    const everything = [...ids].sort();
    expect(await shownByNewIndex(2, ids)).toEqual({ searched: everything, details: everything });

    expect(await erase('user_erased')).toBe(1);
    const remaining = [kept.wallpaperId];
    expect(await shownByNewIndex(3, ids)).toEqual({ searched: remaining, details: remaining });
  });
});
