import { describe, expect, it } from "vitest";
import {
	applyOverrides,
	extractKeys,
	filterApplicableSecrets,
	knownUserSecrets,
	parseEnvValues,
	resolveGenerateMarker,
	syncKnownSecretsToContent,
} from "./env-pipeline.ts";
import { functionalDetailTests } from "../test-tags.ts";

describe(
	"Asset first Source service credentials",
	functionalDetailTests,
	() => {
		it("adds the service token without changing an existing secret lacking a final newline", () => {
			const previous = "CLERK_SECRET_KEY=test-existing-clerk-secret";
			const updated = parseEnvValues(
				syncKnownSecretsToContent(previous, knownUserSecrets),
			);
			expect(updated.CLERK_SECRET_KEY).toBe("test-existing-clerk-secret");
			expect(updated.ASSET_FIRST_SOURCE_SERVICE_TOKEN).toMatch(
				/^[a-f0-9]{64}$/,
			);
		});

		it("generates one persistent token shared by User and Asset only", () => {
			const content = syncKnownSecretsToContent("", knownUserSecrets);
			const secrets = parseEnvValues(content);
			expect(secrets.ASSET_FIRST_SOURCE_SERVICE_TOKEN).toMatch(
				/^[a-f0-9]{64}$/,
			);
			expect(syncKnownSecretsToContent(content, knownUserSecrets)).toBe(
				content,
			);

			for (const service of ["apps/user", "apps/asset"]) {
				const example = "ASSET_FIRST_SOURCE_SERVICE_TOKEN=\n";
				const applicable = filterApplicableSecrets(
					secrets,
					extractKeys(example),
					service,
					() => {},
				);
				expect(
					parseEnvValues(applyOverrides(example, applicable, {}))
						.ASSET_FIRST_SOURCE_SERVICE_TOKEN,
				).toBe(secrets.ASSET_FIRST_SOURCE_SERVICE_TOKEN);
			}

			const webSecrets = filterApplicableSecrets(
				secrets,
				extractKeys("VITE_USER_URL=/user\n"),
				"apps/web",
				() => {},
			);
			expect(webSecrets).not.toHaveProperty("ASSET_FIRST_SOURCE_SERVICE_TOKEN");
		});

		it("supports explicit token regeneration and preserves an existing configured token", () => {
			const regenerated = resolveGenerateMarker(
				"ASSET_FIRST_SOURCE_SERVICE_TOKEN={GENERATE}\n",
				knownUserSecrets,
			);
			expect(regenerated.secrets).toHaveProperty(
				"ASSET_FIRST_SOURCE_SERVICE_TOKEN",
				expect.stringMatching(/^[a-f0-9]{64}$/),
			);
			const preserved = resolveGenerateMarker(
				regenerated.content,
				knownUserSecrets,
			);
			expect(preserved).toEqual(regenerated);
		});
	},
);

it.each(["ASSET_ANALYSIS_SERVICE_TOKEN", "ASSET_FIRST_SOURCE_SERVICE_TOKEN"])(
	"generates a separate credential for %s",
	functionalDetailTests,
	(name) => {
		const secrets = parseEnvValues(
			syncKnownSecretsToContent("", knownUserSecrets),
		);
		expect(secrets[name]).toMatch(/^[a-f0-9]{64}$/);
		expect(
			Object.values(secrets).filter((secret) => secret === secrets[name]),
		).toHaveLength(1);
	},
);
