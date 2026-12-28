# Sign in

A signed-out visitor signs in with email and password and sees their name in the user menu.

## Sub-features

- `sign-in-form` signs in with email and password.
- `sign-in-menu` shows the signed-in user in the header menu.
- `sign-in-gate` sends a signed-out visitor from the upload page to sign in.

## How to get to it (user POV)

- Choose `Sign in` in the header user menu.
- Open `/web/upload` while signed out and choose the sign-in link.

## Driving it with verify-drive

Preconditions:

- Run the journey with `--anonymous`.
- Read the credentials from `process.env.E2E_BASE_TEST_EMAIL` and `process.env.E2E_BASE_TEST_PASSWORD`, after loading `apps/web-e2e/.env` with `process.loadEnvFile`. Never print them, and capture only after the password field is cleared or the page has left the form.

- **Open the form.** `await page.goto("/web/")` then `await page.getByTestId("user-menu-sign-in-link").click()`. The URL ends in `/sign-in`.
- **Sign in.** Fill `sign-in-email-input` and `sign-in-password-input` by test id, then click `sign-in-submit-button`. The URL no longer ends in `/sign-in`.
- **Proof.** `await expect(page.getByTestId("user-menu-user-name")).toContainText(/\S+/)`, then `capture("signed-in")`.
- **Upload gate.** In a fresh `--anonymous` run, `await page.goto("/web/upload")`. `upload-auth-gate` is visible and `upload-auth-gate-sign-in-link` leads to `/sign-in`.

## Gotchas

- The video records every frame of an `--anonymous` journey, including typed text. The password and email fields mask input, so don't type credentials into any other field.
- A wrong password shows `sign-in-error-alert` instead of navigating. Report that as a configuration failure, not an app failure.
