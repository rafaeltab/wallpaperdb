import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { GenericContainer } from 'testcontainers';
import { beforeAll, it } from 'vitest';
import { runTelemetryContainer } from './telemetry-container.js';

const services = [
  'ingestor',
  'gateway',
  'asset',
  'user',
  'tags',
  'color-extractor',
  'variant-generator',
];
const cases = [
  ...services.map((service) => ({ service, outage: 'unresolved' })),
  ...['refused', 'stalled', 'error'].map((outage) => ({ service: 'ingestor', outage })),
];

beforeAll(() => {
  const filters = services
    .filter((service) => service !== 'ingestor')
    .map((service) => `--filter=@wallpaperdb/${service}`)
    .join(' ');
  execFileSync('make', ['build', `TURBO_FLAGS=${filters} --concurrency=2`], {
    cwd: resolve('../..'),
    stdio: 'inherit',
  });
}, 120_000);

it.concurrent.for(cases)(
  'keeps fresh-connection HTTP uploads available during $service exporter $outage failure and recovers',
  { timeout: 90_000 },
  async ({ service, outage }, { expect }) => {
    const root = resolve('../..');
    const collector = process.env.NODE_V8_COVERAGE;
    if (collector) mkdirSync(collector, { recursive: true });
    const mounts = [{ source: root, target: root, mode: 'ro' as const }];
    const coverageMounts = collector
      ? [{ source: collector, target: collector, mode: 'rw' as const }]
      : [];
    const diagnostics = await runTelemetryContainer(
      new GenericContainer('node:22-bookworm')
        .withBindMounts([...mounts, ...coverageMounts])
        .withWorkingDir(`${root}/apps/ingestor`)
        .withEnvironment({
          ...(collector && {
            NODE_V8_COVERAGE: collector,
            COVERAGE_OWNER: `${process.getuid?.()}:${process.getgid?.()}`,
          }),
          TELEMETRY_SERVICE: service,
          TELEMETRY_OUTAGE_MODE: outage,
          OTEL_BSP_SCHEDULE_DELAY: '100',
          OTEL_BSP_MAX_EXPORT_BATCH_SIZE: '1',
          OTEL_BLRP_SCHEDULE_DELAY: '100',
          OTEL_BLRP_MAX_EXPORT_BATCH_SIZE: '1',
        })
        .withCommand([
          'sh',
          '-c',
          'printf \'nameserver 127.0.0.1\\noptions timeout:10 attempts:1\\n\' > /etc/resolv.conf; node dist/compiled/test/fixtures/telemetry-outage.js; result=$?; if [ -n "$NODE_V8_COVERAGE" ]; then chown "$COVERAGE_OWNER" "$NODE_V8_COVERAGE"/coverage-*.json || exit 1; fi; echo OUTAGE_EXIT=$result; exit $result',
        ])
    );
    console.log(diagnostics);
    expect(diagnostics).toContain('OUTAGE_EXIT=0');
    expect(diagnostics).toContain('"phase":"collector-restored"');
    expect(diagnostics).toContain('"pendingSystemLookups":0');
  }
);
