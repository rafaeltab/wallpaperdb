import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { expect, test } from "@playwright/test";

import {
  BASE_USER_AUTH,
  ensureAuthPersonaBypassesClientTrust,
  formatAuthSetupFailure,
  resolveAuthCredentials,
  resolveAuthStorageStatePath,
} from "../src/auth-state.ts";
import { ClerkRequests } from "../src/clerk-requests.ts";
import { journeyTests } from "./tags.ts";

test.setTimeout(60000);

test(
  "authenticates the seeded base user and saves browser state",
  journeyTests,
  async ({ page }, testInfo) => {
    const { email, password } = resolveAuthCredentials(process.env);

    await ensureAuthPersonaBypassesClientTrust(process.env);

    const clerkRequests = new ClerkRequests();
    page.on("request", (request) =>
      clerkRequests.started(request, request.url()),
    );
    page.on("requestfinished", (request) => clerkRequests.finished(request));
    page.on("requestfailed", (request) =>
      clerkRequests.failed(request, request.failure()?.errorText),
    );

    const emailInput = page.getByTestId("sign-in-email-input");

    for (let attempt = 0; attempt < 3; attempt += 1) {
      clerkRequests.reset();
      await page.goto("/web/sign-in");

      try {
        await emailInput.waitFor({ state: "visible", timeout: 10000 });
        break;
      } catch (error) {
        if (attempt === 2) {
          throw error;
        }
      }
    }

    // The form accepts a submission before Clerk has loaded, but if Clerk never
    // loads it sends nothing and shows no error. One limit covers both steps.
    const signInDeadline = Date.now() + 15000;
    try {
      await page.waitForFunction(
        () => {
          const clerk: unknown = Reflect.get(window, "Clerk");
          return (
            typeof clerk === "object" &&
            clerk !== null &&
            Reflect.get(clerk, "loaded") === true
          );
        },
        undefined,
        { timeout: 15000 },
      );
    } catch (error) {
      throw new Error(
        `Clerk did not load, so sign-in was not attempted.\n${clerkRequests.describe()}`,
        { cause: error },
      );
    }

    await emailInput.fill(email);
    await page.getByTestId("sign-in-password-input").fill(password);
    await page.getByTestId("sign-in-submit-button").click();

    const authError = page.getByRole("alert").first();
    // Zero would mean no limit.
    const timeout = Math.max(1, signInDeadline - Date.now());

    try {
      await Promise.race([
        page.waitForURL((url) => !url.pathname.endsWith("/sign-in"), {
          timeout,
        }),
        authError.waitFor({ state: "visible", timeout }).then(async () => {
          throw new Error(
            formatAuthSetupFailure(
              BASE_USER_AUTH,
              (await authError.textContent()) ?? undefined,
            ),
          );
        }),
      ]);
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes("Browser E2E auth setup failed")
      ) {
        throw error;
      }

      throw new Error(
        formatAuthSetupFailure(
          BASE_USER_AUTH,
          error instanceof Error ? error.message : String(error),
        ),
      );
    }

    await expect(page).not.toHaveURL(/\/sign-in(?:\?|$)/);

    const storageStatePath =
      testInfo.project.metadata.authStorageStatePath ??
      resolveAuthStorageStatePath(process.env);
    mkdirSync(dirname(storageStatePath), { recursive: true });
    await page.context().storageState({ path: storageStatePath });
  },
);
