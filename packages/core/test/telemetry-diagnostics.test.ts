import { expect, it, vi } from "vitest";
import { TelemetryExportTransport } from "../src/telemetry/index.js";
import { functionalDetailTests } from "./helpers/tags.js";

type DiagnosticWriter = NonNullable<
  NonNullable<ConstructorParameters<typeof TelemetryExportTransport>[0]>["writeDiagnostic"]
>;

it(
  "reports recovery only after every failing exporter recovers",
  functionalDetailTests,
  async () => {
    const write = vi.fn<DiagnosticWriter>((_fd, message, callback) => {
      callback(null, Buffer.byteLength(message), message);
    });
    const transport = new TelemetryExportTransport({ writeDiagnostic: write });
    const signal = () => {
      let code = 1;
      return {
        exporter: transport.monitor({
          export(_items: readonly unknown[], callback: (result: { code: number }) => void) {
            callback({ code });
          },
        }),
        recover() {
          code = 0;
        },
      };
    };
    const traces = signal();
    const logs = signal();
    const metrics = signal();
    metrics.recover();
    const now = vi.spyOn(Date, "now").mockReturnValue(100_000);
    const completed = vi.fn();
    try {
      traces.exporter.export([], completed);
      logs.exporter.export([], completed);
      expect(write).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenLastCalledWith(
        process.stderr.fd,
        "telemetry export unavailable; bounded best-effort export\n",
        expect.any(Function)
      );
      now.mockReturnValue(130_001);
      metrics.exporter.export([], completed);
      traces.recover();
      traces.exporter.export([], completed);
      expect(write).toHaveBeenCalledTimes(1);
      logs.recover();
      logs.exporter.export([], completed);
      expect(write).toHaveBeenCalledTimes(2);
      expect(write).toHaveBeenLastCalledWith(
        process.stderr.fd,
        "telemetry export recovered; bounded best-effort export\n",
        expect.any(Function)
      );
      expect(completed).toHaveBeenCalledTimes(5);
    } finally {
      now.mockRestore();
      await transport.close();
    }
  }
);

it(
  "preserves export completion when the local diagnostic output throws",
  functionalDetailTests,
  async () => {
    const write = vi.fn<DiagnosticWriter>(() => {
      throw new Error("Local diagnostic output unavailable");
    });
    const transport = new TelemetryExportTransport({ writeDiagnostic: write });
    const exporter = transport.monitor({
      export(_items: readonly unknown[], callback: (result: { code: number }) => void) {
        callback({ code: 1 });
      },
    });
    const completion = vi.fn();
    try {
      expect(() => exporter.export([], completion)).not.toThrow();
      expect(completion).toHaveBeenCalledWith({ code: 1 });
    } finally {
      await transport.close();
    }
  }
);

it(
  "reports recovery after the diagnostic rate limit expires",
  functionalDetailTests,
  async ({ onTestFinished }) => {
    const write = vi.fn<DiagnosticWriter>((_fd, message, done) => {
      done(null, Buffer.byteLength(message), message);
    });
    const transport = new TelemetryExportTransport({ writeDiagnostic: write });
    onTestFinished(() => transport.close());
    const now = vi.spyOn(Date, "now").mockReturnValue(100_000);
    onTestFinished(() => now.mockRestore());
    let code = 1;
    const exporter = transport.monitor({
      export(_items: readonly unknown[], callback: (result: { code: number }) => void) {
        callback({ code });
      },
    });

    exporter.export([], () => undefined);
    code = 0;
    exporter.export([], () => undefined);
    expect(write).toHaveBeenCalledTimes(1);

    now.mockReturnValue(130_000);
    exporter.export([], () => undefined);
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.lastCall?.[1]).toBe(
      "telemetry export recovered; bounded best-effort export\n"
    );
  }
);

it(
  "does not add diagnostic output while stderr is backpressured",
  functionalDetailTests,
  async () => {
    const write = vi.fn<DiagnosticWriter>(() => undefined);
    const transport = new TelemetryExportTransport({ writeDiagnostic: write });
    const exporter = transport.monitor({
      export(_items: readonly unknown[], callback: (result: { code: number }) => void) {
        callback({ code: 1 });
      },
    });
    const draining = vi.spyOn(process.stderr, "writableNeedDrain", "get").mockReturnValue(true);
    try {
      exporter.export([], () => undefined);
      expect(write).not.toHaveBeenCalled();
    } finally {
      draining.mockRestore();
      await transport.close();
    }
  }
);

it(
  "bounds pending diagnostics across transports without delaying export completion or close",
  functionalDetailTests,
  async () => {
    const write = vi.fn<DiagnosticWriter>(() => undefined);
    const transports = [
      new TelemetryExportTransport({ writeDiagnostic: write }),
      new TelemetryExportTransport({ writeDiagnostic: write }),
    ];
    const exporters = transports.map((transport) =>
      transport.monitor({
        export(_items: readonly unknown[], callback: (result: { code: number }) => void) {
          callback({ code: 1 });
        },
      })
    );
    const now = vi.spyOn(Date, "now").mockReturnValue(100_000);
    const completion = vi.fn();
    try {
      exporters[0]?.export([], completion);
      now.mockReturnValue(130_001);
      exporters[0]?.export([], completion);
      exporters[1]?.export([], completion);
      expect(write).toHaveBeenCalledTimes(1);
      expect(completion).toHaveBeenCalledTimes(3);
      await transports[0]?.close();

      // The OS callback may arrive after the transport closes. It must release the
      // shared slot even on error, without a retry or a recursive diagnostic.
      const pending = write.mock.calls[0];
      expect(pending).toBeDefined();
      await new Promise<void>((resolve) => setImmediate(resolve));
      pending?.[2](Object.assign(new Error("Broken pipe"), { code: "EPIPE" }), 0, pending[1]);
      expect(write).toHaveBeenCalledTimes(1);
      now.mockReturnValue(160_002);
      exporters[1]?.export([], completion);
      expect(write).toHaveBeenCalledTimes(2);
      const partial = write.mock.calls[1];
      partial?.[2](null, 1, partial[1]);
      expect(write).toHaveBeenCalledTimes(2);
      await transports[1]?.close();
      now.mockReturnValue(190_003);
      exporters[1]?.export([], completion);
      expect(completion).toHaveBeenCalledTimes(5);
      expect(write).toHaveBeenCalledTimes(2);
    } finally {
      for (const [_fd, message, callback] of write.mock.calls) callback(null, 0, message);
      now.mockRestore();
      for (const transport of transports) await transport.close();
    }
  }
);
