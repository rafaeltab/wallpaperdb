import { describe, expect, it } from "vitest";
import {
  databaseFailure,
  incomingRequestAttributes,
  InstrumentationErrorPrivacy,
  privateError,
  requestLogSerializers,
} from "../src/index.js";
import { functionalDetailTests } from "./helpers/tags.js";

describe("Telemetry privacy", functionalDetailTests, () => {
  it("logs the matched route instead of the requested address", () => {
    const logged = requestLogSerializers.req({
      method: "DELETE",
      host: "user.example",
      ip: "10.0.0.1",
      socket: { remotePort: 4000 },
      routeOptions: { url: "/profile/me/aliases/:handle" },
      ...{ url: "/profile/me/aliases/private-handle?token=private-token" },
    });
    expect(logged).toEqual({
      method: "DELETE",
      route: "/profile/me/aliases/:handle",
      host: "user.example",
      remoteAddress: "10.0.0.1",
      remotePort: 4000,
    });
  });

  it("does not repeat an address that matched no route", () => {
    const logged = requestLogSerializers.req({
      method: "GET",
      routeOptions: {},
      ...{ url: "/private-handle" },
    });
    expect(logged).toMatchObject({ method: "GET", route: "unmatched" });
    expect(JSON.stringify(logged)).not.toContain("private-handle");
  });

  it("overrides every address attribute of an incoming request span", () => {
    const recorded = {
      "http.method": "GET",
      "http.url": "http://user/aliases/private-handle",
      "http.target": "/aliases/private-handle",
      "url.path": "/aliases/private-handle",
      "url.query": "token=private-token",
      ...incomingRequestAttributes(),
    };
    expect(JSON.parse(JSON.stringify(recorded))).toEqual({ "http.method": "GET" });
  });

  it("keeps an error's type, code and call sites without its message", () => {
    const error = Object.assign(new TypeError("Invalid Handle\nprivate-handle"), {
      code: "ERR_INVALID",
      input: "private-handle",
    });
    const logged = privateError(error);
    expect(logged).toMatchObject({ type: "TypeError", code: "ERR_INVALID" });
    expect(logged.stack).toContain("privacy.test");
    expect(JSON.stringify(logged)).not.toContain("private-handle");
    expect(privateError("private-handle")).toEqual({ type: "UnknownError" });
  });

  it("keeps a PostgreSQL failure's state and constraint without the rejected row", () => {
    const rejected = Object.assign(new Error("violates check constraint"), {
      severity: "ERROR",
      code: "23514",
      detail: "Failing row contains (private-owner, private payload).",
      table: "outbox",
      constraint: "outbox_status",
    });
    expect(databaseFailure(rejected)).toEqual({
      sqlState: "23514",
      table: "outbox",
      constraint: "outbox_status",
    });
  });

  it("leaves failures that did not come from PostgreSQL unchanged", () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    expect(databaseFailure(refused)).toBe(refused);
    expect(databaseFailure(undefined)).toBeUndefined();
  });

  it("removes error text recorded by library instrumentation but not by service spans", () => {
    const ended = (scope: string) => ({
      instrumentationScope: { name: scope },
      status: { code: 2, message: "private-text" },
      events: [
        {
          attributes: {
            "exception.type": "GraphQLError",
            "exception.message": "private-text",
            "exception.stacktrace": "GraphQLError: private-text\n    at parse (parser.js:1:1)",
          },
        },
        {},
      ],
    });
    const library = ended("@opentelemetry/instrumentation-graphql");
    const service = ended("user");
    const privacy = new InstrumentationErrorPrivacy();
    privacy.onEnd(library);
    privacy.onEnd(service);
    expect(library).toMatchObject({
      status: { code: 2 },
      events: [
        {
          attributes: {
            "exception.type": "GraphQLError",
            "exception.stacktrace": "    at parse (parser.js:1:1)",
          },
        },
        {},
      ],
    });
    expect(JSON.stringify(library)).not.toContain("private-text");
    expect(service).toEqual(ended("user"));
  });
});
