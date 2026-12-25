/** How long WALLPAPER, ASSET and PROFILE keep events. infra/nats/init/setup-streams.sh applies it. */
export const DOMAIN_EVENT_RETENTION_MS = 7 * 86_400_000;

export type EventRetention =
  | { readonly state: "expected" }
  | {
      /** `shorter` can lose events that a consumer still needs. `longer` only keeps personal data
       * for longer than expected. */
      readonly state: "shorter" | "longer";
      readonly message: string;
      readonly attributes: Readonly<Record<string, string>>;
    };

const days = (milliseconds: number) => `${Number((milliseconds / 86_400_000).toFixed(2))}d`;

/** Compares a stream's `max_age`, which NATS reports in nanoseconds with 0 for unlimited. */
export function domainEventRetention({
  name,
  max_age,
}: {
  readonly name: string;
  readonly max_age: number;
}): EventRetention {
  const actual = max_age > 0 ? max_age / 1_000_000 : Number.POSITIVE_INFINITY;
  if (actual === DOMAIN_EVENT_RETENTION_MS) return { state: "expected" };
  const found = Number.isFinite(actual) ? days(actual) : "unlimited";
  const expected = days(DOMAIN_EVENT_RETENTION_MS);
  const attributes = {
    "stream.name": name,
    "stream.age_limit": found,
    "stream.expected_age_limit": expected,
  };
  return actual < DOMAIN_EVENT_RETENTION_MS
    ? {
        state: "shorter",
        message: `Stream ${name} must keep events for at least ${expected} (found ${found}). Raise its max_age`,
        attributes,
      }
    : {
        state: "longer",
        message:
          "Stream keeps events longer than expected; they can contain personal data, so a longer limit should be temporary",
        attributes,
      };
}
