import { isIP } from 'node:net';
import {
  Config as Configuration,
  ConfigProvider,
  Effect,
  Option,
  Schema,
  SchemaIssue,
} from 'effect';

const urlString = Schema.String.check(
  Schema.makeFilter((value) => URL.canParse(value), { expected: 'an absolute URL' })
);
const positiveInteger = Schema.Int.check(Schema.isGreaterThan(0));
const boundedPort = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }));
const secret = Schema.Redacted(Schema.String.check(Schema.isMinLength(32)));
const positive = (name: string, fallback: number) =>
  Configuration.schema(positiveInteger, name).pipe(Configuration.withDefault(fallback));
const boolean = (name: string, fallback: boolean) =>
  Configuration.Literals(['true', 'false'], name).pipe(
    Configuration.map((value) => value === 'true'),
    Configuration.withDefault(fallback)
  );
const optional = <A>(config: Configuration.Config<A>) =>
  config.pipe(Configuration.option, Configuration.map(Option.getOrUndefined));
/** The example environment leaves a credential empty until one is generated. */
const optionalSecret = (name: string) =>
  optional(Configuration.schema(Schema.Union([Schema.Literal(''), secret]), name)).pipe(
    Configuration.map((value) => value || undefined)
  );

function proxyAddresses(value: string): string[] {
  return value.trim() === '' ? [] : value.split(',').map((address) => address.trim());
}
function isProxyAddress(value: string): boolean {
  const [address, prefix, ...extra] = value.split('/');
  if (!address || extra.length > 0) return false;
  const version = isIP(address);
  if (version === 0) return false;
  return (
    prefix === undefined ||
    (/^\d+$/.test(prefix) && Number(prefix) > 0 && Number(prefix) <= (version === 4 ? 32 : 128))
  );
}

export class GatewayConfigurationError extends Schema.TaggedError<GatewayConfigurationError>()(
  'GatewayConfigurationError',
  { message: Schema.String, fields: Schema.Array(Schema.String) }
) {}

const configurationIssues = SchemaIssue.makeFormatterStandardSchemaV1();

function configurationError(error: Configuration.ConfigError): GatewayConfigurationError {
  const fields =
    error.cause._tag === 'SchemaError'
      ? configurationIssues(error.cause.issue).issues.map((issue) =>
          (issue.path ?? [])
            .map((part) => String(typeof part === 'object' ? part.key : part))
            .join('.')
        )
      : [];
  return new GatewayConfigurationError({
    message: 'Invalid gateway configuration',
    fields: [...new Set(fields)],
  });
}

/** A new version replays retained events, which must not reach the index of another version. */
function versionedIndex(name: string, projectionVersion: number): string {
  return projectionVersion === 1 ? name : `${name}_v${projectionVersion}`;
}

/** Configuration and defaults are resolved once, before constructing the service graph. */
export const gatewayConfig = Effect.gen(function* () {
  const nodeEnv = yield* Configuration.Literals(
    ['development', 'production', 'test'],
    'NODE_ENV'
  ).pipe(Configuration.withDefault('development'));
  const proxies = Configuration.schema(
    Schema.String.check(
      Schema.makeFilter(
        (value) => {
          const addresses = proxyAddresses(value);
          return (
            (nodeEnv !== 'production' || addresses.length > 0) && addresses.every(isProxyAddress)
          );
        },
        {
          expected:
            'explicit trusted proxy IP addresses or nonzero CIDR ranges; required in production',
        }
      )
    ),
    'TRUSTED_PROXIES'
  ).pipe(Configuration.map(proxyAddresses));
  return yield* Configuration.all({
    nodeEnv: Configuration.succeed(nodeEnv),
    trustedProxies:
      nodeEnv === 'production' ? proxies : proxies.pipe(Configuration.withDefault([])),
    port: Configuration.schema(boundedPort, 'PORT').pipe(Configuration.withDefault(3004)),
    opensearchUrl: Configuration.schema(urlString, 'OPENSEARCH_URL'),
    opensearchIndex: optional(Configuration.NonEmptyString('OPENSEARCH_INDEX')),
    opensearchProfileIndex: optional(Configuration.NonEmptyString('OPENSEARCH_PROFILE_INDEX')),
    opensearchAssetColorsIndex: optional(
      Configuration.NonEmptyString('OPENSEARCH_ASSET_COLORS_INDEX')
    ),
    opensearchAssetCapabilitiesIndex: optional(
      Configuration.NonEmptyString('OPENSEARCH_ASSET_CAPABILITIES_INDEX')
    ),
    opensearchUsername: optional(Configuration.String('OPENSEARCH_USERNAME')),
    opensearchPassword: optional(Configuration.Redacted('OPENSEARCH_PASSWORD')),
    natsUrl: Configuration.schema(urlString, 'NATS_URL'),
    projectionVersion: positive('PROJECTION_VERSION', 1),
    natsStream: Configuration.String('NATS_STREAM').pipe(Configuration.withDefault('WALLPAPER')),
    redisHost: Configuration.NonEmptyString('REDIS_HOST').pipe(
      Configuration.withDefault('localhost')
    ),
    redisPort: Configuration.schema(boundedPort, 'REDIS_PORT').pipe(
      Configuration.withDefault(6379)
    ),
    redisPassword: optional(Configuration.Redacted('REDIS_PASSWORD')),
    redisEnabled: boolean('REDIS_ENABLED', true),
    otelEndpoint: optional(Configuration.schema(urlString, 'OTEL_EXPORTER_OTLP_ENDPOINT')),
    otelServiceName: Configuration.NonEmptyString('OTEL_SERVICE_NAME').pipe(
      Configuration.withDefault('gateway')
    ),
    assetServiceUrl: Configuration.schema(urlString, 'ASSET_SERVICE_URL'),
    userServiceUrl: Configuration.schema(urlString, 'USER_SERVICE_URL'),
    wallpaperServiceUrl: Configuration.schema(urlString, 'WALLPAPER_SERVICE_URL'),
    colorExtractorServiceUrl: Configuration.schema(urlString, 'COLOR_EXTRACTOR_SERVICE_URL'),
    assetPrivateUrl: Configuration.schema(urlString, 'ASSET_PRIVATE_URL'),
    assetPublicBaseUrl: optional(
      Configuration.schema(Schema.Union([Schema.Literal(''), urlString]), 'ASSET_PUBLIC_BASE_URL')
    ).pipe(Configuration.map((value) => value || undefined)),
    assetPublicPath: Configuration.NonEmptyString('ASSET_PUBLIC_PATH').pipe(
      Configuration.withDefault('/asset')
    ),
    graphqlDeadlineMs: positive('GRAPHQL_DEADLINE_MS', 5000),
    graphqlMaxActive: positive('GRAPHQL_MAX_ACTIVE', 32),
    graphqlMaxDepth: positive('GRAPHQL_MAX_DEPTH', 7),
    graphqlMaxComplexity: positive('GRAPHQL_MAX_COMPLEXITY', 2000),
    graphqlMaxUniqueFields: positive('GRAPHQL_MAX_UNIQUE_FIELDS', 50),
    graphqlMaxAliases: positive('GRAPHQL_MAX_ALIASES', 20),
    graphqlMaxBatchSize: positive('GRAPHQL_MAX_BATCH_SIZE', 10),
    graphqlIntrospectionEnabled: boolean('GRAPHQL_INTROSPECTION_ENABLED', nodeEnv !== 'production'),
    rateLimitEnabled: boolean('RATE_LIMIT_ENABLED', true),
    quotaCapacity: positive('QUOTA_CAPACITY', 1000000),
    quotaRefillMs: positive('QUOTA_REFILL_MS', 60000),
    quotaFallbackCapacity: positive('QUOTA_FALLBACK_CAPACITY', 100000),
    quotaFallbackRefillMs: positive('QUOTA_FALLBACK_REFILL_MS', 60000),
    quotaFallbackMaxVisitors: positive('QUOTA_FALLBACK_MAX_VISITORS', 10000),
    cursorSecret: Configuration.schema(secret, 'CURSOR_SECRET'),
    backfillServiceToken: optionalSecret('GATEWAY_BACKFILL_SERVICE_TOKEN'),
    operatorToken: optionalSecret('GATEWAY_OPERATOR_TOKEN'),
    cursorExpirationMs: positive('CURSOR_EXPIRATION_MS', 7 * 24 * 60 * 60 * 1000),
  });
}).pipe(
  Effect.mapError(configurationError),
  Effect.flatMap((config) => {
    const fields: string[] = [];
    if (config.quotaCapacity < Math.max(config.graphqlMaxComplexity, 100))
      fields.push('QUOTA_CAPACITY');
    if (config.quotaFallbackCapacity < Math.max(config.graphqlMaxComplexity, 100))
      fields.push('QUOTA_FALLBACK_CAPACITY');
    if (config.nodeEnv === 'production') {
      if (!config.rateLimitEnabled) fields.push('RATE_LIMIT_ENABLED');
      if (!config.redisEnabled) fields.push('REDIS_ENABLED');
    }
    return fields.length
      ? Effect.fail(
          new GatewayConfigurationError({ message: 'Invalid gateway configuration', fields })
        )
      : Effect.succeed({
          ...config,
          opensearchIndex:
            config.opensearchIndex ?? versionedIndex('wallpapers', config.projectionVersion),
          opensearchProfileIndex:
            config.opensearchProfileIndex ?? versionedIndex('profiles', config.projectionVersion),
          opensearchAssetColorsIndex:
            config.opensearchAssetColorsIndex ??
            versionedIndex('asset-colors', config.projectionVersion),
          opensearchAssetCapabilitiesIndex:
            config.opensearchAssetCapabilitiesIndex ??
            versionedIndex('asset-capabilities', config.projectionVersion),
        });
  })
);

export type Config = Effect.Success<typeof gatewayConfig>;

/** Synchronous embedding boundary; production bootstrap evaluates gatewayConfig directly. */
export function loadConfig(
  environment: Readonly<Record<string, string | undefined>> = process.env
): Config {
  return Effect.runSync(
    gatewayConfig.pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown(environment, { preserveEmptyStrings: true })
      )
    )
  );
}
