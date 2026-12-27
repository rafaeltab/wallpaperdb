import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { context, metrics, propagation, trace } from '@opentelemetry/api';
import { logs } from '@opentelemetry/api-logs';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';

export interface ExportedOtlpSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly kind: number;
  readonly status: { readonly code?: number };
  readonly events?: ReadonlyArray<{
    readonly name: string;
    readonly attributes: ReadonlyArray<{ key: string; value: { stringValue?: string } }>;
  }>;
}

interface TraceExportBody {
  readonly resourceSpans: ReadonlyArray<{
    readonly scopeSpans: ReadonlyArray<{ readonly spans: readonly ExportedOtlpSpan[] }>;
  }>;
}

export function resetOtelGlobals() {
  logs.disable();
  trace.disable();
  metrics.disable();
  context.disable();
  propagation.disable();
}

export class OtlpCollectorProtocol {
  readonly requests: string[] = [];
  readonly payloads: Buffer[] = [];
  readonly exportedSpans: ExportedOtlpSpan[] = [];
  readonly sockets = new Set<Socket>();

  constructor(
    private readonly server: Server,
    readonly endpoint: string
  ) {}

  get rawPayloadText(): string {
    return Buffer.concat(this.payloads).toString();
  }

  get latin1PayloadText(): string {
    return this.payloads.map((chunk) => chunk.toString('latin1')).join('\n');
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      this.server.close((error) => (error ? reject(error) : resolve()))
    );
  }
}

export async function startOtlpCollector(
  options: {
    mode?: 'ok' | 'unavailable' | 'stall' | 'streaming';
    parseTraces?: boolean;
    handler?: (request: IncomingMessage, response: ServerResponse) => void;
  } = {}
): Promise<OtlpCollectorProtocol> {
  const mode = options.mode ?? 'ok';
  const requests: string[] = [];
  const payloads: Buffer[] = [];
  const exportedSpans: ExportedOtlpSpan[] = [];
  const sockets = new Set<Socket>();

  const server = createServer((request, response) => {
    requests.push(request.url ?? '');
    if (options.handler) {
      options.handler(request, response);
      return;
    }
    if (mode === 'stall' || mode === 'streaming') {
      request.resume();
      if (mode === 'streaming') {
        response.writeHead(200);
        response.write(' ');
        const interval = setInterval(() => response.write(' '), 100);
        response.once('close', () => clearInterval(interval));
      }
      return;
    }
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      payloads.push(chunk);
    });
    request.on('end', () => {
      if (options.parseTraces && request.url === '/v1/traces') {
        const body = JSON.parse(Buffer.concat(chunks).toString()) as TraceExportBody;
        for (const resource of body.resourceSpans) {
          for (const scope of resource.scopeSpans) exportedSpans.push(...scope.spans);
        }
      }
      response.writeHead(mode === 'unavailable' ? 503 : 200);
      response.end();
    });
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP collector address');

  const collector = new OtlpCollectorProtocol(server, `http://127.0.0.1:${address.port}`);
  Object.defineProperty(collector, 'requests', { value: requests });
  Object.defineProperty(collector, 'payloads', { value: payloads });
  Object.defineProperty(collector, 'exportedSpans', { value: exportedSpans });
  Object.defineProperty(collector, 'sockets', { value: sockets });
  return collector;
}

export function createInMemoryTracer() {
  const exporter = new InMemorySpanExporter();
  const provider = new NodeTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  provider.register();
  return {
    exporter,
    async flushAndReadSpans() {
      await provider.forceFlush();
      return exporter.getFinishedSpans();
    },
    async close() {
      resetOtelGlobals();
      await provider.shutdown();
    },
  };
}

export async function runTelemetryPrivacyProbe(): Promise<string> {
  const collector = await startOtlpCollector();
  try {
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['dist/compiled/test/fixtures/telemetry-privacy.js', collector.endpoint],
        {
          // The fixture's own fetch client would record the addresses it requests.
          env: { ...process.env, OTEL_NODE_DISABLED_INSTRUMENTATIONS: 'undici' },
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 20_000,
        }
      );
      const chunks: Buffer[] = [];
      child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk));
      child.once('error', reject);
      child.once('close', (code) => {
        const written = Buffer.concat(chunks).toString();
        if (code === 0) resolve(written);
        else reject(new Error(written));
      });
    });
    return `${collector.latin1PayloadText}\n${output}`;
  } finally {
    await collector.close();
  }
}
