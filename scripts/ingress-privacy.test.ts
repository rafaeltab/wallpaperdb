import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { expect, test } from "vitest";
import { commandTests } from "./test-tags.ts";

const caddyfile = resolve(import.meta.dirname, "../infra/caddy/Caddyfile");
// Without a network every service is unreachable, which makes Caddy log the whole request.
const requests = `
caddy run --config /etc/caddy/Caddyfile --adapter caddyfile &
for attempt in $(seq 50); do nc -z 127.0.0.1 8080 && break; sleep 0.1; done
wget -q -O /dev/null http://127.0.0.1:8080/user/erasure-status/token-in-address?page=1
wget -q -O /dev/null http://127.0.0.1:8080/web/erasure-status/token-in-address/more
wget -q -O /dev/null http://127.0.0.1:8080/user//Erasure-Status//token-in-other-case
wget -q -O /dev/null http://127.0.0.1:8080/user/erasure%2Dstatus/token-in-encoded-name
wget -q -O /dev/null http://127.0.0.1:8080/user/erasure-status%2Ftoken-in-encoded-path
wget -q -O /dev/null http://127.0.0.1:8080/user/erasure-status/token-in-encoded%2Dtoken
wget -q -O /dev/null --header "Referer: http://localhost/web/erasure%2Dstatus/token-in-encoded-referrer" http://127.0.0.1:8080/gateway/encoded
wget -q -O /dev/null --header "Referer: http://localhost/web/erasure-status/token-in-referrer" http://127.0.0.1:8080/gateway/graphql
kill %1; wait
`;

test("the ingress keeps erasure receipt tokens out of its logs", {
	...commandTests,
	timeout: 120_000,
}, () => {
	const { stdout, stderr, status } = spawnSync(
		"docker",
		[
			"run",
			"--rm",
			"--network=none",
			"--env=INGRESS_PORT=8080",
			`--volume=${caddyfile}:/etc/caddy/Caddyfile:ro`,
			"caddy:2-alpine",
			"sh",
			"-c",
			requests,
		],
		{ encoding: "utf8", timeout: 110_000 },
	);
	const logs = stdout + stderr;
	expect(status, logs).toBe(0);
	// Caddy still reports each failed request, so a missing token isn't a missing log line.
	expect(logs).toContain('"uri":"/user/erasure-status/REDACTED"');
	expect(logs).toContain('"uri":"/user//Erasure-Status/REDACTED"');
	expect(logs).toContain('"uri":"/user/erasure%REDACTED"');
	expect(logs).toContain('"uri":"/user/erasure-status%REDACTED"');
	expect(logs).toContain('"Referer":["http://localhost/web/erasure%REDACTED"]');
	expect(logs).toContain('"uri":"/web/erasure-status/REDACTED"');
	expect(logs).toContain(
		'"Referer":["http://localhost/web/erasure-status/REDACTED"]',
	);
	expect(logs).not.toMatch(/token-in-/);
});
