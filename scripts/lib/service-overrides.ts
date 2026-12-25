/** Docker-internal addresses that replace the host defaults in every example file. */
export const globalOverrides = {
	S3_ENDPOINT: "http://seaweedfs:9000",
	NATS_URL: "nats://nats:4222",
	OTEL_EXPORTER_OTLP_ENDPOINT: "http://lgtm:4318",
	REDIS_HOST: "redis",
	REDIS_PORT: "6379",
	REDIS_ENABLED: "true",
};

type ServiceEnvironment = {
	projectName: string;
	ports: Record<string, number>;
	repoRoot: string;
};

const databaseUrl = (name: string) =>
	`postgresql://wallpaperdb:wallpaperdb@postgres:5432/wallpaperdb_${name}`;

export function buildServiceOverrides(): Record<
	string,
	Record<string, string | ((ctx: ServiceEnvironment) => string)>
> {
	return {
		infra: {
			COMPOSE_PROJECT_NAME: (ctx) => ctx.projectName,
			INGRESS_PORT: (ctx) => String(ctx.ports.INGRESS_PORT),
			POSTGRES_HOST_PORT: (ctx) => String(ctx.ports.POSTGRES_HOST_PORT),
			S3_API_HOST_PORT: (ctx) => String(ctx.ports.S3_API_HOST_PORT),
			NATS_HOST_PORT: (ctx) => String(ctx.ports.NATS_HOST_PORT),
			REDIS_HOST_PORT: (ctx) => String(ctx.ports.REDIS_HOST_PORT),
			OPENSEARCH_HOST_PORT: (ctx) => String(ctx.ports.OPENSEARCH_HOST_PORT),
			OTEL_HTTP_HOST_PORT: (ctx) => String(ctx.ports.OTEL_HTTP_HOST_PORT),
			OTEL_GRPC_HOST_PORT: (ctx) => String(ctx.ports.OTEL_GRPC_HOST_PORT),
		},
		"apps/factory": {
			FACTORY_PORT: (ctx) => String(ctx.ports.FACTORY_PORT),
			FACTORY_PROJECT: (ctx) => ctx.repoRoot,
		},
		"apps/asset": {
			DATABASE_URL: databaseUrl("media"),
		},
		"apps/gateway": {
			OPENSEARCH_URL: "http://opensearch:9200",
			ASSET_SERVICE_URL: (ctx) =>
				`http://localhost:${ctx.ports.INGRESS_PORT}/asset`,
			USER_SERVICE_URL: "http://user:3009",
			WALLPAPER_SERVICE_URL: "http://wallpaper:3010",
			COLOR_EXTRACTOR_SERVICE_URL: "http://color-extractor:3007",
			ASSET_PRIVATE_URL: "http://asset:3003",
			ASSET_PUBLIC_PATH: "/asset",
			ASSET_PUBLIC_BASE_URL: "",
		},
		"apps/user": {
			DATABASE_URL: databaseUrl("user"),
			WALLPAPER_SERVICE_URL: "http://wallpaper:3010",
			ASSET_SERVICE_URL: "http://asset:3003",
		},
		"apps/wallpaper": {
			DATABASE_URL: databaseUrl("wallpaper"),
		},
		"apps/tags": {
			DATABASE_URL: databaseUrl("tags"),
		},
		"apps/color-extractor": { DATABASE_URL: databaseUrl("color_extractor") },
		"apps/web": {
			VITE_BASE_PATH: "/web",
			VITE_GATEWAY_URL: "/gateway/graphql",
			VITE_USER_URL: "/user",
			VITE_ASSET_URL: "/asset",
		},
		"apps/web-e2e": {
			PLAYWRIGHT_BASE_URL: (ctx) =>
				`http://localhost:${ctx.ports.INGRESS_PORT}/web`,
		},
	};
}
