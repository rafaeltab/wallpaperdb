import { Cause, Effect } from "effect";
import type { TelemetryExportTransport } from "./export-transport.js";

interface TelemetryShutdown {
  readonly service: string;
  readonly endpoint: string;
  readonly sdk: { shutdown(): Promise<void> };
  readonly traceExporter: { forceFlush(): Promise<void> };
  readonly transports: TelemetryExportTransport;
}

/** Keep useful error fields while excluding raw inputs, response bodies, stacks and nested objects. */
export function telemetryDiagnostic(cause: unknown, endpoint: string) {
  const error = Cause.isUnknownError(cause) ? cause.cause : cause;
  if (!(error instanceof Error)) return { name: "UnknownError" };
  const redact = redactEndpoint(endpoint);
  return {
    name: redact(error.name),
    message: redact(error.message),
    ...("code" in error && (typeof error.code === "string" || typeof error.code === "number")
      ? { code: typeof error.code === "string" ? redact(error.code) : error.code }
      : {}),
  };
}

/** Include encoded and decoded forms, because an error may quote either. */
function endpointSecrets(endpoint: string): string[] {
  const secrets = [endpoint];
  try {
    const url = new URL(endpoint);
    const query = url.search.slice(1).split("&");
    secrets.push(url.username, url.password, ...url.searchParams.values());
    secrets.push(...query, ...query.map((pair) => pair.slice(pair.indexOf("=") + 1)));
  } catch {
    // Malformed endpoint errors still exclude their raw input and redact the complete endpoint.
  }
  return [...secrets, ...secrets.map(decoded)]
    .filter((secret) => secret !== "")
    .sort((left, right) => right.length - left.length);
}

function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    // An invalid escape in one value must not stop redaction of the other credentials.
    return value;
  }
}

/** URLs, user info and query strings, with or without a scheme, and assigned values. */
const privateWord = /:\/\/|@|\?.|=/;
/** Whatever follows a credential's name may be its value, in any notation. */
const namedCredential =
  /(token|secret|passw(?:or)?d|credential|authorization|bearer|basic|cookie|session|signature|key).+/is;

/** Unlabelled tokens mix digits and lowercase letters, unlike words, addresses and error codes. */
function isPrivate(word: string): boolean {
  return privateWord.test(word) || (word.length >= 16 && /\d/.test(word) && /[a-z]/.test(word));
}

function redactEndpoint(endpoint: string) {
  const secrets = endpointSecrets(endpoint);
  return (text: string) => {
    let safe = text;
    for (const secret of secrets) safe = safe.replaceAll(secret, "[redacted]");
    return safe
      .replace(/\S+/g, (word) => (isPrivate(word) ? "[redacted]" : word))
      .replace(namedCredential, "$1 [redacted]")
      .replace(/\p{Cc}/gu, " ")
      .slice(0, 512);
  };
}

/**
 * Shutting down the span processor does not wait for a scheduled export, unlike logs and
 * metrics. The exporter allows one export at a time, so the final batch would be rejected,
 * and that rejection would cut off every signal. Flush the exporter first.
 */
async function flushAndShutDown({ sdk, traceExporter }: TelemetryShutdown): Promise<void> {
  try {
    await traceExporter.forceFlush();
  } finally {
    // biome-ignore lint/nursery/noJsRestrictedProperties: services must call this helper instead.
    await sdk.shutdown();
  }
}

export const shutdownTelemetry = (telemetry: TelemetryShutdown): Effect.Effect<void> =>
  Effect.tryPromise(() => flushAndShutDown(telemetry)).pipe(
    Effect.interruptible,
    Effect.timeout("4 seconds"),
    Effect.catch((error) =>
      Effect.logWarning(`${telemetry.service} telemetry shutdown failed`, {
        cause: telemetryDiagnostic(error, telemetry.endpoint),
      })
    ),
    Effect.ensuring(Effect.promise(() => telemetry.transports.close()))
  );
