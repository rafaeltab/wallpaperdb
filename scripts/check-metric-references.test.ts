import { resolve } from "node:path";
import { expect, test, type TestContext } from "vitest";
import {
	collectDefinedMetrics,
	extractPromqlMetricRefs,
	repositoryMetricReferenceErrors,
} from "./check-metric-references.ts";
import { createTemporaryFixture } from "./test-fixtures/turbo-lint-fixture.ts";
import { functionalDetailTests } from "./test-tags.ts";

const repositoryRoot = resolve(import.meta.dirname, "..");

function createFixture(t: TestContext & object) {
	return createTemporaryFixture(t, "metric-references-");
}

test(
	"extracts direct metric names and __name__ alternations from PromQL without mistaking labels, functions, or keywords",
	functionalDetailTests,
	() => {
		expect(
			extractPromqlMetricRefs(
				'histogram_quantile(0.95, sum by (le, operation) (rate({__name__=~"(wallpaper_upload|asset_source_upload)_duration_ms_bucket",operation!="upload_bytes"}[5m])))',
			),
		).toEqual([
			{ kind: "exact", value: "wallpaper_upload_duration_ms_bucket" },
			{ kind: "exact", value: "asset_source_upload_duration_ms_bucket" },
		]);

		expect(
			extractPromqlMetricRefs(
				'(time() - user_dependency_observed_at_seconds > bool 120) or absent_over_time(user_dependency_healthy{dependency="database",required="true"}[5m])',
			),
		).toEqual([
			{ kind: "exact", value: "user_dependency_observed_at_seconds" },
			{ kind: "exact", value: "user_dependency_healthy" },
		]);
	},
);

test(
	"accepts matching metrics with Prometheus suffixes and built-in metrics, and reports stale references",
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
			"apps/factory/src/availability.ts",
			"Metric.gauge('factory_scheduler_healthy');\n",
		);
		fixture.write(
			"apps/gateway/src/ignored.test.ts",
			"recordCounter('test.only.metric', 1);\n",
		);
		fixture.write(
			"infra/grafana/dashboards/overview.json",
			JSON.stringify({
				panels: [
					{
						targets: [
							{
								expr: "sum(rate(admission_quota_denied_total[$__rate_interval]))",
							},
							{
								expr: "histogram_quantile(0.95, sum by (le) (rate(graphql_query_duration_ms_bucket[5m])))",
							},
							{
								expr: "min(admission_usage_available) + up + process_cpu_seconds_total",
							},
							{
								expr: "sum(rate(stale_dashboard_metric_total[5m]))",
							},
							{
								expr: "sum(rate(test_only_metric_total[5m]))",
							},
						],
					},
				],
			}),
		);
		fixture.write(
			"infra/grafana/provisioning/alerting/alerts.yaml",
			[
				"groups:",
				"  - rules:",
				"      - data:",
				"          - model:",
				"              expr: min(factory_scheduler_healthy_ratio)",
				"      - data:",
				"          - model:",
				"              expr: >-",
				"                (time() - missing_alert_metric > bool 120)",
				"                or absent_over_time(factory_scheduler_healthy_ratio[5m])",
			].join("\n"),
		);

		expect(collectDefinedMetrics(fixture.root)).toEqual(
			new Set([
				"admission_quota_denied",
				"graphql_query_duration_ms",
				"admission_usage_available",
				"factory_scheduler_healthy",
			]),
		);

		expect(repositoryMetricReferenceErrors(fixture.root)).toEqual([
			'infra/grafana/dashboards/overview.json: unknown metric "stale_dashboard_metric_total"',
			'infra/grafana/dashboards/overview.json: unknown metric "test_only_metric_total"',
			'infra/grafana/provisioning/alerting/alerts.yaml: unknown metric "missing_alert_metric"',
		]);
	},
);

test(
	"all metric references in repository infra/grafana dashboards and alerts exist in source code",
	functionalDetailTests,
	() => {
		expect(repositoryMetricReferenceErrors(repositoryRoot)).toEqual([]);
	},
);
