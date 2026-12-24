import { describe, expect, it } from "vitest";

import { ClerkRequests } from "../src/clerk-requests.ts";
import { functionalDetailTests } from "./helpers/tags.ts";

const clerk = "https://example.clerk.accounts.dev";
const script = `${clerk}/npm/@clerk/clerk-js@6/dist/clerk.browser.js`;

describe("ClerkRequests", functionalDetailTests, () => {
  it("names the script that never got a response", () => {
    const requests = new ClerkRequests();
    const answered = {};
    requests.started({}, script);
    requests.started(answered, `${clerk}/npm/@clerk/ui@1/dist/ui.browser.js`);
    requests.finished(answered);

    expect(requests.describe()).toBe(`No response: ${script}`);
  });

  it("names a failed request with its reason", () => {
    const requests = new ClerkRequests();
    const request = {};
    requests.started(request, script);
    requests.failed(request, "net::ERR_NETWORK_CHANGED");

    expect(requests.describe()).toBe(
      `Failed: ${script} (net::ERR_NETWORK_CHANGED)`,
    );
  });

  it("names a stalled Clerk API call without its query string", () => {
    const requests = new ClerkRequests();
    const loaded = {};
    requests.started(loaded, script);
    requests.finished(loaded);
    requests.started({}, `${clerk}/v1/environment?__clerk_db_jwt=secret`);

    expect(requests.describe()).toBe(`No response: ${clerk}/v1/environment`);
  });

  it("leaves out requests to other hosts", () => {
    const requests = new ClerkRequests();
    requests.started({}, "http://localhost:8000/web/src/main.tsx");

    expect(requests.describe()).toBe("The page requested nothing from Clerk.");
  });

  it("forgets the page before a reload, including its late events", () => {
    const requests = new ClerkRequests();
    const abandoned = {};
    const loaded = {};
    requests.started(abandoned, script);
    requests.reset();
    requests.failed(abandoned, "net::ERR_ABORTED");
    requests.started(loaded, script);
    requests.finished(loaded);

    expect(requests.describe()).toBe("Every request to Clerk was answered.");
  });
});
