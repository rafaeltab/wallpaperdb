import { createServer, type ServerResponse } from "node:http";
import { context, propagation, trace } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { NodeSDK, tracing } from "@opentelemetry/sdk-node";
import { Effect, Fiber, Logger } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it, vi } from "vitest";
import {
  shutdownTelemetry,
  TelemetryExportTransport,
  telemetryBatchOptions,
} from "../src/index.js";
import { drivenAdapterIntegrationTests, functionalDetailTests } from "./helpers/tags.js";

function recordLogs() {
  const entries: unknown[] = [];
  const logger = Logger.make<unknown, void>(({ message }) => {
    entries.push(message);
  });
  return { entries, layer: Logger.layer([logger]) };
}

describe("Telemetry shutdown against a collector", drivenAdapterIntegrationTests, () => {
  it("delivers the final spans when shutdown starts during a scheduled export", async ({
    onTestFinished,
  }) => {
    const received: string[] = [];
    let scheduled: ServerResponse | undefined;
    const collector = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        received.push(Buffer.concat(chunks).toString());
        if (received.length === 1) scheduled = response;
        else response.end("{}");
      });
    });
    await new Promise<void>((resolve) => {
      collector.listen(0, "127.0.0.1", resolve);
    });
    onTestFinished(async () => {
      trace.disable();
      context.disable();
      propagation.disable();
      collector.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        collector.close((error) => (error ? reject(error) : resolve()));
      });
    });
    const address = collector.address();
    if (!address || typeof address === "string") throw new Error("Missing collector TCP address");
    const endpoint = `http://127.0.0.1:${address.port}`;
    const transports = new TelemetryExportTransport();
    const traceExporter = transports.monitor(
      new OTLPTraceExporter({ ...transports.options, url: `${endpoint}/v1/traces` })
    );
    const sdk = new NodeSDK({
      spanProcessors: [new tracing.BatchSpanProcessor(traceExporter, telemetryBatchOptions)],
      metricReaders: [],
      logRecordProcessors: [],
    });
    sdk.start();
    const tracer = trace.getTracer("contract");
    // A full batch exports at once instead of after the scheduled delay.
    for (let index = 0; index < telemetryBatchOptions.maxExportBatchSize; index++) {
      tracer.startSpan("scheduled.span").end();
    }
    await vi.waitFor(() => expect(scheduled).toBeDefined(), { timeout: 5000, interval: 10 });
    tracer.startSpan("final.span").end();

    const { entries, layer } = recordLogs();
    const stopped = Effect.runPromise(
      shutdownTelemetry({ service: "Contract", endpoint, sdk, traceExporter, transports }).pipe(
        Effect.provide(layer)
      )
    );
    // Shutdown has started, and the collector still holds the scheduled export.
    setImmediate(() => scheduled?.end("{}"));
    await stopped;

    const delivered = received.map((body) => body.includes("final.span"));
    expect(delivered).toEqual([false, true]);
    expect(entries).toEqual([]);
  });
});

/** Records the order of the shutdown steps. Each step succeeds unless a test replaces it. */
function controlledTelemetry(
  steps: { forceFlush?: () => Promise<void>; shutdown?: () => Promise<void> } = {},
  endpoint = "http://collector.test:4318"
) {
  const order: string[] = [];
  const transports = new TelemetryExportTransport();
  vi.spyOn(transports, "close").mockImplementation(async () => {
    order.push("close transports");
  });
  const telemetry = {
    service: "Contract",
    endpoint,
    traceExporter: {
      forceFlush: async () => {
        order.push("flush traces");
        await steps.forceFlush?.();
      },
    },
    sdk: {
      shutdown: async () => {
        order.push("shut down SDK");
        await steps.shutdown?.();
      },
    },
    transports,
  };
  return { order, telemetry };
}

async function loggedShutdownFailure(error: unknown, endpoint?: string) {
  const { telemetry } = controlledTelemetry({ shutdown: () => Promise.reject(error) }, endpoint);
  const { entries, layer } = recordLogs();
  await Effect.runPromise(shutdownTelemetry(telemetry).pipe(Effect.provide(layer)));
  return entries;
}

describe("Telemetry shutdown", functionalDetailTests, () => {
  it("flushes traces before the SDK and closes transports last", async () => {
    const { order, telemetry } = controlledTelemetry();
    const { entries, layer } = recordLogs();
    await Effect.runPromise(shutdownTelemetry(telemetry).pipe(Effect.provide(layer)));
    expect(order).toEqual(["flush traces", "shut down SDK", "close transports"]);
    expect(entries).toEqual([]);
  });

  it("finishes the remaining cleanup and logs the cause when the flush fails", async () => {
    const { order, telemetry } = controlledTelemetry({
      forceFlush: () => Promise.reject(new Error("Flush rejected")),
    });
    const { entries, layer } = recordLogs();
    await Effect.runPromise(shutdownTelemetry(telemetry).pipe(Effect.provide(layer)));
    expect(order).toEqual(["flush traces", "shut down SDK", "close transports"]);
    expect(entries).toEqual([
      [
        "Contract telemetry shutdown failed",
        { cause: { name: "Error", message: "Flush rejected" } },
      ],
    ]);
  });

  it.each(["forceFlush", "shutdown"] as const)(
    "closes transports after four seconds when %s stalls",
    async (step) => {
      const { order, telemetry } = controlledTelemetry({ [step]: () => new Promise(() => {}) });
      const { entries, layer } = recordLogs();
      await Effect.runPromise(
        Effect.gen(function* () {
          const stopping = yield* Effect.forkChild(shutdownTelemetry(telemetry), {
            startImmediately: true,
          });
          yield* TestClock.adjust("3999 millis");
          expect(order).not.toContain("close transports");
          yield* TestClock.adjust("1 millis");
          yield* Fiber.join(stopping);
        }).pipe(Effect.provide([layer, TestClock.layer()]))
      );
      expect(order.at(-1)).toBe("close transports");
      expect(entries).toEqual([
        [
          "Contract telemetry shutdown failed",
          { cause: expect.objectContaining({ name: "TimeoutError" }) },
        ],
      ]);
    }
  );

  it.each([
    ["connect ECONNREFUSED 10.0.0.7:4318", "ECONNREFUSED"],
    ["Stream closed with error code NGHTTP2_REFUSED_STREAM", "ERR_HTTP2_STREAM_ERROR"],
    ["Service Unavailable", 503],
  ])("logs the name, message and code that explain the failure: %s", async (message, code) => {
    const error = Object.assign(new Error(message), {
      name: "OTLPExporterError",
      code,
      data: "private collector response body",
    });
    expect(await loggedShutdownFailure(error)).toEqual([
      [
        "Contract telemetry shutdown failed",
        { cause: { name: "OTLPExporterError", message, code } },
      ],
    ]);
  });

  it.each([
    ["the configured endpoint", "POST http://operator:private@collector.test/?key=private"],
    ["user info with URL delimiters", "http://operator:(pri'va)private@other.test/v1/traces"],
    ["another URL's query", "redirected to https://other.test/v1/traces?sig=private"],
    ["a URL without a scheme", "proxy operator:private@other.test:4318 refused"],
    ["a relative URL's query", "GET /v1/traces?sig=private failed"],
    ["a bearer token", "rejected Bearer private"],
    ["a described bearer token", "invalid bearer token private"],
    ["an authorization header", "authorization: ApiKey private"],
    ["a named token", 'rejected {"access_token": "private"}'],
    ["a quoted token", 'invalid token "private"'],
    ["an API key", "x-api-key=private is not allowed"],
    ["a described API key", "invalid API key private"],
    ["a secret key", "secret_key: private"],
    ["a cookie", "cookie: session=private"],
    ["a signature", "sig=private rejected"],
    ["an unlabelled token", "rejected eyJhbGciOiJIUzI1NiJ9.private.dBjftJeZ4CVP"],
  ])("never logs credentials from %s", async (_source, message) => {
    const error = Object.assign(new Error(`Export failed: ${message}`), { code: message });
    error.name = message;
    const logged = JSON.stringify(
      await loggedShutdownFailure(error, "http://operator:private@collector.test/?key=private")
    );
    const unrelated = JSON.stringify(await loggedShutdownFailure(error));
    expect(logged).toContain("Export failed");
    for (const entry of [logged, unrelated]) {
      expect(entry).not.toContain("private");
      expect(entry).not.toContain("operator");
    }
  });

  it.each([
    ["decoded user info", "http://operator:p%2Fr%2Bi%20vate@collector.test", "p/r+i vate"],
    ["encoded user info", "http://operator:p%2Fr%2Bi%20vate@collector.test", "p%2Fr%2Bi%20vate"],
    ["a decoded query value", "http://collector.test/?key=p%2Fr%2Bi+vate", "p/r+i vate"],
    ["an encoded query value", "http://collector.test/?key=p%2Fr%2Bi+vate", "p%2Fr%2Bi+vate"],
    ["a query without a value", "http://collector.test/?private", "private"],
    ["an invalid escape", "http://operator:p%rivate@collector.test", "p%rivate"],
  ])("never logs the endpoint's credentials from %s", async (_source, endpoint, credential) => {
    const entries = await loggedShutdownFailure(new Error(`Rejected ${credential}`), endpoint);
    expect(entries).toEqual([
      [
        "Contract telemetry shutdown failed",
        { cause: { name: "Error", message: "Rejected [redacted]" } },
      ],
    ]);
  });
});
