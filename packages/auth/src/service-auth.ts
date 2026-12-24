import { createHash, timingSafeEqual } from "node:crypto";

/** Returns the calling service, or null when the Authorization header proves none. */
export type ServiceAuthenticator<Service extends string> = (
  authorization: string | undefined
) => Service | null;

const minimumTokenLength = 32;
const digest = (value: string) => createHash("sha256").update(value).digest();

/** Each service presents its own bearer token. A service without a token is never authenticated. */
export function serviceAuthenticator<Service extends string>(
  tokens: Readonly<Record<Service, string | undefined>>
): ServiceAuthenticator<Service> {
  const credentials: { service: Service; digest: Buffer }[] = [];
  for (const service in tokens) {
    const token = tokens[service];
    if (token === undefined) continue;
    if (token.length < minimumTokenLength)
      throw new Error(
        `The service token of ${service} must have at least ${minimumTokenLength} characters`
      );
    credentials.push({ service, digest: digest(`Bearer ${token}`) });
  }
  if (new Set(credentials.map((entry) => entry.digest.toString("hex"))).size < credentials.length)
    throw new Error("Service tokens must be distinct");
  return (authorization) => {
    const presented = digest(authorization ?? "");
    return credentials.find((entry) => timingSafeEqual(entry.digest, presented))?.service ?? null;
  };
}
