import { expect, type Page } from "@playwright/test";

type Reply = { status: number; body: Record<string, unknown> | null };

/** Calls a service through the ingress with the signed-in owner's session token. */
export async function call(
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

export async function propose(
  page: Page,
  assetId: string,
  operation: "add" | "replace-set" | { readonly replaces: string },
  expectedSourceSetRevision: string,
  picture: Buffer,
) {
  const intent = {
    ...(typeof operation === "string"
      ? { operation }
      : { operation: "replace-one", targetSourceId: operation.replaces }),
    expectedSourceSetRevision,
  };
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

/** Signs the owner in and ensures the Profile that names them publicly. */
export async function signIn(
  page: Page,
  owner: { email: string; password: string },
) {
  await page.goto("/web/sign-in");
  await page.getByTestId("sign-in-email-input").fill(owner.email);
  await page.getByTestId("sign-in-password-input").fill(owner.password);
  await page.getByTestId("sign-in-submit-button").click();
  await expect(page).not.toHaveURL(/\/sign-in(?:\?|$)/, { timeout: 30000 });

  const profile = await call(page, "/user/profile/me/ensure", {
    method: "POST",
  });
  expect(profile.status).toBe(200);
  return profile;
}

/** Signs the owner in and attaches `picture` as the first Source of a new Profile picture Asset. */
export async function attachProfilePicture(
  page: Page,
  owner: { email: string; password: string },
  picture: Buffer,
) {
  const profile = await signIn(page, owner);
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

  const first = await propose(page, assetId, "add", "0", picture);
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
  return assetId;
}
