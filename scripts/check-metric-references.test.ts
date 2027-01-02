import { resolve } from "node:path";
import { expect, test, type TestContext } from "vitest";
import { repositoryMetricReferenceErrors } from "./check-metric-references.ts";
import { createTemporaryFixture } from "./test-fixtures/turbo-lint-fixture.ts";
import { functionalDetailTests } from "./test-tags.ts";

const repositoryRoot = resolve(import.meta.dirname, "..");

function createFixture(t: TestContext & object) {
	return createTemporaryFixture(t, "metric-references-");
}

function writeDashboard(
	fixture: ReturnType<typeof createFixture>,
	name: string,
	expressions: readonly string[],
) {
	fixture.write(
		`infra/grafana/dashboards/${name}.json`,
		JSON.stringify({
			panels: [{ targets: expressions.map((expr) => ({ expr })) }],
		}),
	);
}

test(
	"accepts metrics defined in apps and packages with Prometheus suffixes and ignores built-in metrics",
	functionalDetailTests,
	(t) => {
		const fixture = createFixture(t);
		fixture.write(
			"apps/gateway/src/telemetry.ts",
			[
				"recordCounter('admission.quota.denied', 1);",
				"recordHistogram('graphql.query.duration_ms', 12);",
				"meter.createObservableGauge('admission.usage.available');",
			].join("\n"),
		);
		fixture.write(
			"packages/shared/src/metrics.ts",
			"Metric.gauge('shared_worker_healthy');\n",
		);
		writeDashboard(fixture, "overview", [
			"sum(rate(admission_quota_denied_total[$__rate_interval]))",
			"histogram_quantile(0.95, sum by (le) (rate(graphql_query_duration_ms_bucket[5m])))",
			"min(admission_usage_available) + min(shared_worker_healthy_ratio)",
			"up + process_cpu_seconds_total",
		]);

		expect(repositoryMetricReferenceErrors(fixture.root)).toEqual([]);
	},
);

test(
	"ignores metric calls inside test files and comments and reports stale dashboard metrics",
	functionalDetailTests,
	(t) => {
		const fixture = createFixture(t);
		fixture.write(
			"apps/gateway/src/metrics.ts",
			[
				"// recordCounter('commented.line.metric', 1);",
				"/* recordHistogram('commented.block.metric', 1); */",
				"recordCounter('live.metric', 1);",
			].join("\n"),
		);
		fixture.write(
			"apps/gateway/src/ignored.test.ts",
			"recordCounter('test.only.metric', 1);\n",
		);
		writeDashboard(fixture, "overview", [
			"sum(rate(live_metric_total[5m]))",
			"sum(rate(commented_line_metric_total[5m]))",
			"sum(rate(commented_block_metric_total[5m]))",
			"sum(rate(test_only_metric_total[5m]))",
		]);

		expect(repositoryMetricReferenceErrors(fixture.root)).toEqual([
			'infra/grafana/dashboards/overview.json: unknown metric "commented_line_metric_total"',
			'infra/grafana/dashboards/overview.json: unknown metric "commented_block_metric_total"',
			'infra/grafana/dashboards/overview.json: unknown metric "test_only_metric_total"',
		]);
	},
);

test(
	"expands __name__ alternations, checks regex patterns, and handles nested braces and Grafana variables",
	functionalDetailTests,
	(t) => {
		const fixture = createFixture(t);
		fixture.write(
			"apps/upload/src/metrics.ts",
			[
				"Metric.counter('wallpaper.upload.requests.total');",
				"Metric.histogram('asset.source_upload.duration_ms');",
			].join("\n"),
		);
		const serviceVar = `\${service}`;
		writeDashboard(fixture, "uploads", [
			`sum by (operation) (rate({__name__=~"(wallpaper_upload|missing_upload)_requests_total",status=~"5[0-9]{2}",service=~"${serviceVar}"}[5m]))`,
			`topk($limit, asset_source_upload_duration_ms_bucket{service=~"${serviceVar}"} * $__interval_ms)`,
			'sum(rate({__name__=~"asset_source_upload_.*"}[5m]))',
			'sum(rate({__name__=~"nonexistent_prefix_.*"}[5m]))',
		]);

		expect(repositoryMetricReferenceErrors(fixture.root)).toEqual([
			'infra/grafana/dashboards/uploads.json: unknown metric "missing_upload_requests_total"',
			'infra/grafana/dashboards/uploads.json: metric pattern "nonexistent_prefix_.*" matches no defined metric',
		]);
	},
);

test(
	"parses quoted, escaped, folded, and multiline plain YAML alert expressions",
	functionalDetailTests,
	(t) => {
		const fixture = createFixture(t);
		fixture.write(
			"apps/factory/src/availability.ts",
			"Metric.gauge('factory_scheduler_healthy');\n",
		);
		fixture.write(
			"infra/grafana/provisioning/alerting/alerts.yaml",
			[
				"groups:",
				"  - rules:",
				"      - data:",
				"          - model:",
				'              expr: "sum(rate({__name__=~\\"(factory_scheduler_healthy|missing_quoted)_ratio\\"}[5m]))"',
				"      - data:",
				"          - model:",
				"              expr: >-",
				"                (time() - missing_folded_metric > bool 120)",
				"                or absent_over_time(factory_scheduler_healthy_ratio[5m])",
				"      - data:",
				"          - model:",
				"              expr:",
				"                min(missing_plain_multiline_metric)",
			].join("\n"),
		);

		expect(repositoryMetricReferenceErrors(fixture.root)).toEqual([
			'infra/grafana/provisioning/alerting/alerts.yaml: unknown metric "missing_quoted_ratio"',
			'infra/grafana/provisioning/alerting/alerts.yaml: unknown metric "missing_folded_metric"',
			'infra/grafana/provisioning/alerting/alerts.yaml: unknown metric "missing_plain_multiline_metric"',
		]);
	},
);

test("reports invalid JSON in dashboard files", functionalDetailTests, (t) => {
	const fixture = createFixture(t);
	fixture.write("infra/grafana/dashboards/broken.json", "{ not json");

	expect(repositoryMetricReferenceErrors(fixture.root)).toEqual([
		"infra/grafana/dashboards/broken.json: invalid JSON",
	]);
});

test(
	"all metric references in repository infra/grafana dashboards and alerts exist in source code",
	functionalDetailTests,
	() => {
		expect(repositoryMetricReferenceErrors(repositoryRoot)).toEqual([]);
	},
);
