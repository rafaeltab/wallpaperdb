# Gateway admission load evidence

These measurements set the initial admission and ingress limits. They come from a development host with a three-wallpaper catalogue. They do not certify production capacity.

## Selected limits

The [configuration](../src/config.ts) owns the gateway defaults. The ingress values are a starting contract for the deployment. Local Caddy does not enforce them.

| Control | Initial value | Reason |
| --- | --- | --- |
| Active GraphQL work | 32 per replica | At 32, every healthy and recovered request succeeded. At 64, latency rose and overload responses appeared. |
| Request deadline | 5,000 ms | The highest measured p99 was 247 ms. Five seconds allows about twenty times that and still ends requests before OpenSearch's ten-second transport timeout. |
| Aggregate ingress rate | 100 requests/s per healthy gateway replica, burst at most 32 per replica | Half the highest paced rate measured. The burst does not exceed a replica's active slots. Quota and active-work rejection remain necessary. |
| Ingress rate per trusted IP | 25 requests/s, burst at most 8 across ingress replicas | The lowest paced rate, which succeeded for both operations. It bounds raw traffic but does not replace cost admission. |
| GraphQL body size at ingress | 16,384 bytes | The largest shipped query envelope is 674 bytes, so this leaves room for variables. It is 64 times below the gateway's current one-MiB ceiling. |

The aggregate rate is a budget for the whole deployment. Ingress instances must share or split it, not each grant all of it. The per-IP limit is also shared across ingress instances.

## Measurements

Measured on 2026-09-29 at gateway commit `9ce8c53f`, through local Caddy with real Redis and OpenSearch. One client IP sent 128 requests per row. The [load script](../scripts/load-admission.ts) defines the cheap and expensive operations. Throughput and latency include rejected requests, so high throughput under denial is not backend throughput.

### Bursts

| Phase | Operation | Client concurrency | Requests/s | p95 ms | p99 ms | 200 | 429 | 503 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Healthy | Cheap | 32 | 622 | 154 | 204 | 128 | 0 | 0 |
| Healthy | Cheap | 64 | 689 | 173 | 183 | 119 | 0 | 9 |
| Healthy | Expensive | 32 | 557 | 72 | 75 | 128 | 0 | 0 |
| Healthy | Expensive | 64 | 565 | 211 | 221 | 114 | 0 | 14 |
| Redis stopped | Cheap | 32 | 763 | 46 | 48 | 128 | 0 | 0 |
| Redis stopped | Cheap | 64 | 740 | 164 | 170 | 127 | 0 | 1 |
| Redis stopped | Expensive | 8 | 718 | 18 | 20 | 75 | 53 | 0 |
| Redis stopped | Expensive | 16 | 1303 | 16 | 23 | 0 | 128 | 0 |
| Redis stopped | Expensive | 32 | 1281 | 37 | 45 | 0 | 128 | 0 |
| Redis stopped | Expensive | 64 | 1068 | 111 | 117 | 1 | 127 | 0 |
| Recovered | Cheap | 32 | 960 | 36 | 40 | 128 | 0 | 0 |
| Recovered | Cheap | 64 | 838 | 142 | 150 | 122 | 0 | 6 |
| Recovered | Expensive | 32 | 713 | 54 | 61 | 128 | 0 | 0 |
| Recovered | Expensive | 64 | 678 | 176 | 187 | 121 | 0 | 7 |

Healthy and recovered runs at concurrency 8 and 16 admitted every request. With Redis stopped, the local budget ran out under expensive traffic. Recovery counts only once a probe's cost-limit header shows the shared limit again; a restarted Redis container alone is not enough.

An earlier run, before shared usage telemetry and local fallback, showed the same pattern. Its highest p99 was 247 ms, for expensive queries at concurrency 64.

### Paced requests

With Redis healthy and the budget refilled, all 1,024 paced requests succeeded.

| Offered requests/s | Cheap p95 / p99 ms | Expensive p95 / p99 ms | Measured requests/s |
| ---: | ---: | ---: | ---: |
| 25 | 8 / 13 | 10 / 12 | 25 |
| 50 | 5 / 7 | 9 / 12 | 50 |
| 100 | 5 / 6 | 6 / 8 | 101 |
| 200 | 4 / 13 | 6 / 8 | 200 to 201 |

Each row lasted only 0.6 to 5.1 seconds. These numbers do not establish sustained rates or production tail latency.

### Body sizes

The shipped web query envelopes are 237 to 674 bytes. Bodies padded with JSON whitespace returned 200 up to 1,048,576 bytes. At 1,048,577 bytes, the gateway returned 413. Local Caddy therefore does not enforce the 16 KiB limit. Concurrent oversized bodies, chunked bodies, slow uploads, and GET URI limits were not measured.

## Reproduce

Use an isolated development stack. Replace the URL with its gateway endpoint.

```sh
make run PACKAGE=gateway SCRIPT=load:admission ARGS='http://localhost:8470/gateway/graphql 128 healthy burst'
make run PACKAGE=gateway SCRIPT=load:admission ARGS='http://localhost:8470/gateway/graphql 128 paced paced'
make run PACKAGE=gateway SCRIPT=load:admission ARGS='http://localhost:8470/gateway/graphql 128 body-probes bodies'
```

1. Let the budget refill without charged traffic before each healthy run.
2. Stop the stack's Redis container and run burst mode with phase `redis-outage`.
3. Start Redis again. Wait until a successful probe's cost-limit header shows the shared limit.
4. Run burst mode with phase `recovered`.
5. Save the output with the host load, catalogue size, quotas, replica count, limits, and commit.

Do not run against production without an approved load window.

## Before production

Repeat the measurements on the chosen production topology:

1. Use a populated catalogue, real browser variables and cursors, realistic shared-IP groups, several gateway replicas, and production resource limits.
2. Run sustained phases as well as bursts.
3. Record successful and rejected throughput separately, with backend latency, memory, CPU, connections, and deadline cancellations.
4. Exercise Redis outage, quota-command saturation, active-work saturation, local-state capacity, recovery, and client disconnects.
5. Check the ingress cases in the [admission decision](adr/0003-weighted-ip-admission-with-bounded-fallback.md).
6. Set the final rates and body limit from those results.

## What tests cover instead

A small load fixture cannot prove these guarantees. `make ci` runs the tests that do.

| Guarantee | Tests |
| --- | --- |
| Weighted admission, inspection penalty, local exhaustion, refill, and recovery | [Admission](../test/admission.test.ts) |
| Operation selection, query limits, spoofed identity, GET/POST, response codes and headers | [GraphQL security](../test/graphql-security.test.ts), [query limits](../test/graphql-security-limits.test.ts), [pagination limits](../test/graphql-security-pagination.test.ts), [transport hardening](../test/graphql-security-transport.test.ts) |
| Atomic shared reservations, denial without debit, Redis outage and reconnect, command saturation | [Redis](../test/redis.test.ts) |
| Per-replica active limits, deadline and disconnect cancellation, slots held until cleanup, shutdown | [HTTP lifecycle](../test/http-lifecycle.test.ts) |
| Production trust and enforcement configuration | [Configuration](../test/config.test.ts) |
| 429 and 503 retry, cached content, paused pagination | [Web client](../../web/test) |
