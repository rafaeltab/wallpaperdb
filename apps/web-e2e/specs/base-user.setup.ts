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
import { journeyTests } from "./tags.ts";

test.setTimeout(60000);

test(
  "authenticates the seeded base user and saves browser state",
  journeyTests,
  async ({ page }, testInfo) => {
    const { email, password } = resolveAuthCredentials(process.env);

    await ensureAuthPersonaBypassesClientTrust(process.env);

    const emailInput = page.getByTestId("sign-in-email-input");

    for (let attempt = 0; attempt < 3; attempt += 1) {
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

    await emailInput.fill(email);
    await page.getByTestId("sign-in-password-input").fill(password);
    await page.getByTestId("sign-in-submit-button").click();

    const authError = page.getByRole("alert").first();

    try {
      await Promise.race([
        page.waitForURL((url) => !url.pathname.endsWith("/sign-in"), {
          timeout: 15000,
        }),
        authError
          .waitFor({ state: "visible", timeout: 15000 })
          .then(async () => {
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
