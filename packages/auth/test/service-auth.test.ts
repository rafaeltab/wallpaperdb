import { describe, expect, it } from "vitest";
import { serviceAuthenticator } from "../src/service-auth.js";
import { functionalDetailTests } from "./helpers/tags.js";

const userToken = "u".repeat(64);
const gatewayToken = "g".repeat(64);

describe("Service authentication", functionalDetailTests, () => {
  it("names the calling service that owns the presented bearer token", () => {
    const authenticate = serviceAuthenticator({ user: userToken, gateway: gatewayToken });

    expect(authenticate(`Bearer ${userToken}`)).toBe("user");
    expect(authenticate(`Bearer ${gatewayToken}`)).toBe("gateway");
  });

  it.each([
    ["a missing header", undefined],
    ["an empty header", ""],
    ["an empty token", "Bearer "],
    ["an unknown token", `Bearer ${"x".repeat(64)}`],
    ["a token prefix", `Bearer ${userToken.slice(0, -1)}`],
    ["a longer token", `Bearer ${userToken}u`],
    ["another scheme", `Basic ${userToken}`],
    ["a bare token", userToken],
  ])("rejects %s", (_case, header) => {
    expect(serviceAuthenticator({ user: userToken })(header)).toBeNull();
  });

  it("rejects every caller whose token is not configured", () => {
    const authenticate = serviceAuthenticator({ user: undefined });

    expect(authenticate("Bearer ")).toBeNull();
    expect(authenticate("Bearer undefined")).toBeNull();
  });

  it("refuses a token shorter than 32 characters without repeating it", () => {
    expect(() => serviceAuthenticator({ user: "short-secret" })).toThrow(
      "The service token of user must have at least 32 characters"
    );
    expect(() => serviceAuthenticator({ user: "" })).toThrow();
  });

  it("refuses two services sharing one token", () => {
    expect(() => serviceAuthenticator({ user: userToken, gateway: userToken })).toThrow(
      "Service tokens must be distinct"
    );
  });
});
