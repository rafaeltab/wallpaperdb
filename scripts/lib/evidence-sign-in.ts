// Playwright resolves from apps/web-e2e at run time, so its types are not
// visible here. These describe only what sign-in uses.
type SignInPage = {
	goto: (url: string) => Promise<unknown>;
	getByTestId: (id: string) => {
		fill: (value: string) => Promise<void>;
		click: () => Promise<void>;
	};
	waitForURL: (
		match: (url: URL) => boolean,
		options: { timeout: number },
	) => Promise<void>;
};
type SignInBrowser = {
	newContext: (options: object) => Promise<{
		newPage: () => Promise<SignInPage>;
		storageState: () => Promise<object>;
		close: () => Promise<void>;
	}>;
};

/** Returns the session instead of saving it, so no failure can leave it on disk. */
export async function signIn(
	browser: SignInBrowser,
	ingress: string,
	env: NodeJS.ProcessEnv,
) {
	const auth = await import("../../apps/web-e2e/src/auth-state.ts");
	const { email, password } = auth.resolveAuthCredentials(env);
	await auth.ensureAuthPersonaBypassesClientTrust(env);
	const context = await browser.newContext({ baseURL: `${ingress}/web` });
	const page = await context.newPage();
	await page.goto(`${ingress}/web/sign-in`);
	await page.getByTestId("sign-in-email-input").fill(email);
	await page.getByTestId("sign-in-password-input").fill(password);
	await page.getByTestId("sign-in-submit-button").click();
	await page.waitForURL((url: URL) => !url.pathname.endsWith("/sign-in"), {
		timeout: 20_000,
	});
	const session = await context.storageState();
	await context.close();
	return session;
}
