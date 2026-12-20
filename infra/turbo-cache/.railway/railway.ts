import {
	bucket,
	defineRailway,
	image,
	preserve,
	project,
	ref,
	service,
} from "railway/iac";

const SERVER_PORT = 3000;

export default defineRailway(() => {
	const artifacts = bucket("turbo-cache-artifacts", {
		region: "iad",
		expiryRules: [{ prefix: "", days: 14 }],
	});

	const server = service("turborepo-remote-cache", {
		source: image(
			"ducktors/turborepo-remote-cache:3.0.7@sha256:2d0217cfdc48852edbae626f3cd48850d0d631f6432cdb75f68271246ba8a2ec",
		),
		regions: { "us-east4-eqdc4a": 1 },
		healthcheck: "/v8/artifacts/status",
		deploy: { restartPolicyType: "ON_FAILURE", restartPolicyMaxRetries: 10 },
		networking: {
			serviceDomains: {
				"wallpaperdb-turbo-cache.up.railway.app": { port: SERVER_PORT },
			},
		},
		env: {
			PORT: String(SERVER_PORT),
			ENABLE_STATUS_LOG: "false",
			AUTH_MODE: "static",
			TURBO_TOKEN: preserve(),
			TURBO_REMOTE_CACHE_SIGNATURE_KEY: preserve(),
			STORAGE_PROVIDER: "s3",
			STORAGE_PATH: ref(artifacts, "BUCKET"),
			S3_ENDPOINT: ref(artifacts, "ENDPOINT"),
			S3_REGION: ref(artifacts, "REGION"),
			S3_ACCESS_KEY: ref(artifacts, "ACCESS_KEY_ID"),
			S3_SECRET_KEY: ref(artifacts, "SECRET_ACCESS_KEY"),
		},
	});

	return project("wallpaperdb-turbo-cache", {
		resources: [artifacts, server],
	});
});
