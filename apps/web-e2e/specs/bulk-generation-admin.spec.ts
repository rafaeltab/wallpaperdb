import { expect, test } from "@playwright/test";

import { journeyTests } from "./tags.ts";

// The dashboard is public in this environment; an anonymous browser must be able to use it.
test.use({ storageState: { cookies: [], origins: [] } });

test(
  "an operator plans bulk generation on /admin and inspects the plan",
  journeyTests,
  async ({ page }) => {
    await page.goto("/web/admin");
    const revision = page.getByTestId("admin-active-revision");
    await expect(revision).toHaveText(/^[a-f0-9]{64}$/);
    const activeRevision = await revision.textContent();

    await page.getByRole("checkbox", { name: "wallpaper" }).check();
    await page.getByTestId("admin-create-plan").click();

    await expect(page).toHaveURL(/\/web\/admin\/plans\/plan_[0-9a-f-]+$/);
    await expect(page.getByTestId("plan-revision")).toHaveText(
      activeRevision ?? "",
    );
    await expect(page.getByTestId("plan-readiness")).toHaveText("Ready", {
      timeout: 30_000,
    });
    const summaries = page.getByTestId("plan-summaries");
    // The 25 configured wallpaper targets fit on the first page.
    await expect(summaries.locator("tbody tr")).toHaveCount(25);
    await expect(summaries).toContainText("3840×2160 · sdr · srgb · inherit");
  },
);
