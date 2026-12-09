import { expect, type Page, type Response, test } from "@playwright/test";
import sharp from "sharp";

import { withDisposableOwner } from "../src/disposable-owner.ts";
import { journeyTests } from "./tags.ts";

test.use({ actionTimeout: 15000, storageState: { cookies: [], origins: [] } });

type Reply = { status: number; body: Record<string, unknown> | null };

/** Calls a service through the ingress with the signed-in owner's session token. */
async function call(
  page: Page,
  path: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    json?: unknown;
    bytes?: Buffer;
  } = {},
): Promise<Reply> {
  // A new document can render before Clerk restores the session used for API tokens.
  await page.waitForFunction(
    () => {
      const clerk: { session?: unknown } | undefined = Reflect.get(
        window,
        "Clerk",
      );
      return Boolean(clerk?.session);
    },
    undefined,
    { timeout: 30000 },
  );
  return page.evaluate(
    async ({ path, method, headers, json, bytes }) => {
      const clerk: { session?: { getToken(): Promise<string | null> } } =
        Reflect.get(window, "Clerk");
      const token = await clerk.session?.getToken();
      if (!token) throw new Error("Missing owner session");
      const response = await fetch(path, {
        method,
        cache: "no-store",
        headers: {
          ...headers,
          Authorization: `Bearer ${token}`,
          ...(json === undefined ? {} : { "Content-Type": "application/json" }),
          ...(bytes === undefined
            ? {}
            : { "Content-Type": "application/octet-stream" }),
        },
        body:
          json !== undefined
            ? JSON.stringify(json)
            : bytes !== undefined
              ? Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0))
              : undefined,
      });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : null };
    },
    {
      path,
      method: init.method ?? "GET",
      headers: init.headers ?? {},
      json: init.json,
      bytes: init.bytes?.toString("base64"),
    },
  );
}

async function propose(
  page: Page,
  assetId: string,
  operation: "add" | "replace-set",
  expectedSourceSetRevision: string,
  picture: Buffer,
) {
  const intent = { operation, expectedSourceSetRevision };
  const created = await call(
    page,
    `/asset/assets/${assetId}/source-candidates`,
    {
      method: "POST",
      headers: { "Idempotency-Key": crypto.randomUUID() },
      json: intent,
    },
  );
  expect(created.status).toBe(201);
  const candidateId = String(created.body?.candidateId);
  const uploaded = await call(
    page,
    `/asset/assets/${assetId}/source-candidates/${candidateId}/bytes`,
    { method: "PUT", bytes: picture },
  );
  expect(uploaded.body).toMatchObject({ status: "ready" });
  return { candidateId, intent };
}

/** Loads the Asset URL as an image in a new document and samples its centre pixel. */
async function displayed(page: Page, url: string) {
  await page.goto("/web/");
  const response = page.waitForResponse(
    (candidate) => new URL(candidate.url()).pathname === url,
  );
  const pixel = await page.evaluate(async (src) => {
    const image = new Image();
    image.src = src;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Missing canvas");
    context.drawImage(image, 0, 0);
    return [...context.getImageData(256, 256, 1, 1).data.slice(0, 3)];
  }, url);
  return { pixel, response: await response };
}

async function validator(response: Response) {
  return (await response.request().allHeaders())["if-none-match"];
}

test(
  "A cached Asset URL revalidates to the replaced picture",
  journeyTests,
  async ({ page }) => {
    test.setTimeout(120000);
    await withDisposableOwner(process.env, async ({ email, password }) => {
      await page.goto("/web/sign-in");
      await page.getByTestId("sign-in-email-input").fill(email);
      await page.getByTestId("sign-in-password-input").fill(password);
      await page.getByTestId("sign-in-submit-button").click();
      await expect(page).not.toHaveURL(/\/sign-in(?:\?|$)/, { timeout: 30000 });

      const profile = await call(page, "/user/profile/me/ensure", {
        method: "POST",
      });
      expect(profile.status).toBe(200);
      const started = await call(page, "/user/profile/me/picture-attachments", {
        method: "POST",
        headers: { "Idempotency-Key": crypto.randomUUID() },
        json: { expectedVersion: profile.body?.version },
      });
      expect(started.status).toBe(202);
      const attachment = `/user/profile/me/picture-attachments/${String(started.body?.attachmentId)}`;
      let assetId = "";
      await expect
        .poll(
          async () => {
            const status = await call(page, attachment);
            assetId = String(status.body?.assetId);
            return status.body?.state;
          },
          { timeout: 30000 },
        )
        .toBe("awaiting-source");

      const red = await sharp({
        create: { width: 512, height: 512, channels: 3, background: "#ff0000" },
      })
        .webp({ lossless: true })
        .toBuffer();
      const first = await propose(page, assetId, "add", "0", red);
      const intentId = crypto.randomUUID();
      expect(
        (
          await call(page, `${attachment}/first-source`, {
            method: "PUT",
            json: { candidateId: first.candidateId, intentId },
          })
        ).status,
      ).toBe(202);
      const accepted = await call(
        page,
        `/asset/assets/${assetId}/source-candidates/${first.candidateId}/accept`,
        {
          method: "POST",
          headers: { "X-Correlation-ID": intentId },
          json: first.intent,
        },
      );
      expect(accepted.body).toMatchObject({ status: "accepted" });
      await expect
        .poll(async () => (await call(page, attachment)).body?.state, {
          timeout: 30000,
        })
        .toBe("attached");

      const url = `/asset/assets/${assetId}`;
      const initial = await displayed(page, url);
      expect(initial.pixel).toEqual([255, 0, 0]);
      expect(initial.response.status()).toBe(200);
      const etag = initial.response.headers().etag;
      expect(initial.response.headers()["cache-control"]).toBe("no-cache");
      expect(etag).toMatch(/^"/);

      // A new document reuses the cached bytes only after the origin confirms the validator.
      const unchanged = await displayed(page, url);
      expect(unchanged.pixel).toEqual([255, 0, 0]);
      expect(await validator(unchanged.response)).toBe(etag);
      // Chromium reports a revalidated cache hit as 200; an origin 304 transfers no body.
      expect(
        (await unchanged.response.request().sizes()).responseBodySize,
      ).toBe(0);

      const blue = await sharp({
        create: { width: 512, height: 512, channels: 3, background: "#0000ff" },
      })
        .webp({ lossless: true })
        .toBuffer();
      const replacement = await propose(
        page,
        assetId,
        "replace-set",
        "1",
        blue,
      );
      expect(
        (
          await call(
            page,
            `/asset/assets/${assetId}/source-candidates/${replacement.candidateId}/accept`,
            { method: "POST", json: replacement.intent },
          )
        ).body,
      ).toMatchObject({ status: "accepted" });

      const replaced = await displayed(page, url);
      expect(await validator(replaced.response)).toBe(etag);
      expect(replaced.response.status()).toBe(200);
      expect(
        (await replaced.response.request().sizes()).responseBodySize,
      ).toBeGreaterThan(0);
      expect(replaced.response.headers().etag).not.toBe(etag);
      expect(replaced.pixel).toEqual([0, 0, 255]);
    });
  },
);
