import { Effect, Option, Schema } from 'effect';
import { ErrorCode } from 'nats';
import { StartupDiagnostic } from '../../startup-diagnostics.js';

export class BrokerError extends Schema.TaggedError<BrokerError>()('BrokerError', {
  operation: Schema.String,
  diagnostic: StartupDiagnostic,
  cause: Schema.Defect(),
}) {}

const decodeBrokerCode = Schema.decodeUnknownOption(
  Schema.Struct({
    code: Schema.Union([
      Schema.Enum(ErrorCode),
      Schema.Literals([
        'ECONNREFUSED',
        'ECONNRESET',
        'ETIMEDOUT',
        'ENOTFOUND',
        'EAI_AGAIN',
        'EHOSTUNREACH',
        'ENETUNREACH',
        'EPIPE',
      ]),
    ]),
  })
);

export function brokerError(operation: string, cause: unknown): BrokerError {
  return new BrokerError({
    operation,
    cause,
    diagnostic: {
      dependency: 'nats',
      operation,
      code: Option.match(decodeBrokerCode(cause), {
        onNone: () => 'UnknownError',
        onSome: ({ code }) => code,
      }),
    },
  });
}

export const notFound = Schema.is(Schema.Struct({ code: Schema.Literal('404') }));

export function broker<A>(operation: string, run: () => Promise<A>): Effect.Effect<A, BrokerError> {
  return Effect.tryPromise({ try: run, catch: (cause) => brokerError(operation, cause) });
}
