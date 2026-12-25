import {
  type AssetCapabilities,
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
import { Redacted } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { originalOnly } from '../helpers/capabilities.js';
import { serveEmptyOwners } from '../helpers/empty-owners.js';
import { serviceCompositionTests } from '../helpers/tags.js';
import { startWallpaperApplication } from '../helpers/wallpaper-application.js';
import { searchSetupTimeout } from '../search-fixture.js';
import { createGatewayTester } from '../setup.js';

const token = 'gateway-backfill-token-of-more-than-32-characters';
const waiting = { timeout: 30_000 };
const PostgresTester = createDefaultTesterBuilder()
  .with(DockerTesterBuilder)
  .with(PostgresTesterBuilder)
  .build();

describe('Gateway filling a new index after a restore', serviceCompositionTests, () => {
  const tester = createGatewayTester({ app: false });
  const database = new PostgresTester().withPostgres();
  let others: Awaited<ReturnType<typeof serveEmptyOwners>>;
  let wallpaper: Awaited<ReturnType<typeof startWallpaperApplication>>;
  const startWallpaper = async () => {
    wallpaper = await startWallpaperApplication({
      databaseUrl: database.postgres.config.connectionStrings.fromHost,
      natsUrl: tester.nats.config.endpoints.fromHost,
      token,
    });
  };
  beforeAll(async () => {
    [others] = await Promise.all([serveEmptyOwners(), tester.setup(), database.setup()]);
    await startWallpaper();
  }, searchSetupTimeout);
  afterAll(async () => {
    await wallpaper?.stop();
    await Promise.all([others?.close(), database.destroy(), tester.destroy()]);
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

  const manager = async () => (await tester.nats.getConnection()).jetstreamManager();
  async function send(type: string, source: string, id: string, data: object) {
    await (await tester.nats.getJsClient()).publish(
      type,
      JSON.stringify({
        specversion: '1.0',
        source: `https://wallpaperdb/${source}`,
        id,
        type,
        time: new Date().toISOString(),
        datacontenttype: 'application/json',
        data,
      })
    );
  }
  /** Sends the command that User sends for every erasure, with a new ID each time. */
  async function erase(contributorId: string) {
    const commandId = crypto.randomUUID();
    await send(ERASE_CONTRIBUTOR_SUBJECT, 'user', `${commandId}:1`, { commandId, contributorId });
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
  async function announce(assetId: string) {
    const data: AssetCapabilities = { assetId, revision: '1', terminal: false, ...originalOnly };
    await send('asset.capabilities', 'asset', `announced-${assetId}`, data);
  }
  /** What a Gateway version shows once its new index is ready and it has handled every event. */
  async function shownByNewIndex(projectionVersion: number, wallpaperIds: string[]) {
    const index = (name: string) => tester.search.index(`${name}_v${projectionVersion}`);
    const gateway = await createApp(
      {
        ...tester.getGatewayConfig(),
        projectionVersion,
        opensearchIndex: index('wallpapers'),
        opensearchProfileIndex: index('profiles'),
        opensearchAssetColorsIndex: index('asset_colors'),
        opensearchAssetCapabilitiesIndex: index('asset_capabilities'),
        userServiceUrl: others.origin,
        colorExtractorServiceUrl: others.origin,
        assetPrivateUrl: others.origin,
        wallpaperServiceUrl: wallpaper.url,
        backfillServiceToken: Redacted.make(token),
      },
      { logger: false, enableOtel: false }
    );
    try {
      await expect
        .poll(async () => (await gateway.inject({ url: '/ready' })).statusCode, waiting)
        .toBe(200);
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
      const response = await gateway.inject({
        method: 'POST',
        url: '/graphql',
        payload: {
          query: `{
            searchWallpapers(first: 50) { edges { node { wallpaperId } } }
            ${wallpaperIds.map((id, at) => `w${at}: getWallpaper(wallpaperId: "${id}") { wallpaperId }`).join('\n')}
          }`,
        },
      });
      const { searchWallpapers, ...details } = response.json().data;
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
    for (const { assetId } of [erased, kept]) await announce(assetId);
    // Without the replay, the restored database brings the erased User's Wallpaper back.
    const everything = [...ids].sort();
    expect(await shownByNewIndex(2, ids)).toEqual({ searched: everything, details: everything });

    expect(await erase('user_erased')).toBe(1);
    const remaining = [kept.wallpaperId];
    expect(await shownByNewIndex(3, ids)).toEqual({ searched: remaining, details: remaining });
  });
});
