import type { Attributes } from "@opentelemetry/api";

interface LoggedRequest {
  readonly method: string;
  readonly host?: string;
  readonly ip?: string;
  readonly socket?: { readonly remotePort?: number };
  readonly routeOptions?: { readonly url?: string };
}

/** Path parameters and query strings can carry Handles, search text and capability tokens. */
export const requestLogSerializers = {
  req: (request: LoggedRequest) => ({
    method: request.method,
    route: request.routeOptions?.url ?? "unmatched",
    host: request.host,
    remoteAddress: request.ip,
    remotePort: request.socket?.remotePort,
  }),
};

/** Undefined values remove what the HTTP instrumentation records; `http.route` still names the operation. */
export const incomingRequestAttributes = (): Attributes => ({
  "http.url": undefined,
  "http.target": undefined,
  "url.full": undefined,
  "url.path": undefined,
  "url.query": undefined,
});

function callSites(stack: string): string {
  return stack
    .split("\n")
    .filter((line) => /^\s+at /.test(line))
    .join("\n");
}

/** An error's message can quote the input that caused it, so only its type, code and call sites remain. */
export function privateError(error: unknown): { type: string; code?: string; stack?: string } {
  if (!(error instanceof Error)) return { type: "UnknownError" };
  const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
  return {
    type: error.name,
    ...(code === undefined ? {} : { code }),
    stack: callSites(error.stack ?? ""),
  };
}

function text(source: object, key: string): string | undefined {
  const value: unknown = Reflect.get(source, key);
  return typeof value === "string" ? value : undefined;
}

/** PostgreSQL quotes the rejected row in its error detail. Other failures pass through unchanged. */
export function databaseFailure(cause: unknown): unknown {
  if (typeof cause !== "object" || cause === null) return cause;
  const sqlState = text(cause, "code");
  if (text(cause, "severity") === undefined || !sqlState || !/^[A-Z0-9]{5}$/.test(sqlState))
    return cause;
  const table = text(cause, "table");
  const constraint = text(cause, "constraint");
  return {
    sqlState,
    ...(table === undefined ? {} : { table }),
    ...(constraint === undefined ? {} : { constraint }),
  };
}

interface EndedSpan {
  readonly instrumentationScope: { readonly name: string };
  readonly status: { message?: string };
  readonly events: ReadonlyArray<{ readonly attributes?: Attributes }>;
}

/** Library instrumentation records errors verbatim. Register it before the exporting processor. */
export class InstrumentationErrorPrivacy {
  onStart(): void {}

  onEnd(span: EndedSpan): void {
    if (!span.instrumentationScope.name.startsWith("@opentelemetry/instrumentation-")) return;
    delete span.status.message;
    for (const { attributes } of span.events) {
      if (!attributes) continue;
      delete attributes["exception.message"];
      const stack = attributes["exception.stacktrace"];
      if (typeof stack === "string") attributes["exception.stacktrace"] = callSites(stack);
    }
  }

  async forceFlush(): Promise<void> {}

  async shutdown(): Promise<void> {}
}
