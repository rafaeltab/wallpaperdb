import { expect, test } from "@playwright/test";

import { journeyTests } from "./tags.ts";

// The services answer these routes with 401 without a credential, so 404 means the ingress refused.
test(
  "The ingress does not forward internal service routes",
  journeyTests,
  async ({ request }) => {
    const firstSource = "internal/assets/asset_1/first-source";
    for (const { method, path } of [
      { method: "GET", path: "/asset/internal/analysis-inputs/analysis_1" },
      { method: "PUT", path: `/asset/${firstSource}` },
      { method: "PUT", path: `/asset/%69${firstSource.slice(1)}` },
      { method: "PUT", path: `/asset//${firstSource}` },
      {
        method: "POST",
        path: `/asset/${firstSource}/candidate_1/accept`,
      },
      { method: "POST", path: "/wallpaper/internal/contributor-wallpapers" },
      { method: "POST", path: "/asset/internal/owned-assets" },
      {
        method: "POST",
        path: "/color-extractor/internal/backfill/asset-colors",
      },
    ])
      expect(
        (await request.fetch(path, { method })).status(),
        `${method} ${path}`,
      ).toBe(404);
    // The same services stay reachable. Readiness, unlike /health, ignores background workers.
    for (const path of [
      "/wallpaper/ready",
      "/asset/ready",
      "/color-extractor/ready",
    ])
      expect((await request.get(path)).status(), path).toBe(200);
  },
);
