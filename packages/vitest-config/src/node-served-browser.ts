import type { BrowserProvider, BrowserProviderOption } from "vitest/node";

interface Route<Response> {
	request(): { resourceType(): string };
	fetch(options: { maxRedirects: number; timeout: number }): Promise<Response>;
	fulfill(options: { response: Response }): Promise<void>;
	fallback(): Promise<void>;
	abort(): Promise<void>;
}

interface PlaywrightContext {
	route(
		url: string,
		handler: <Response>(route: Route<Response>) => Promise<void>,
	): Promise<unknown>;
}

function isPlaywrightContext(context: unknown): context is PlaywrightContext {
	return typeof context === "object" && context !== null && "route" in context;
}

async function serveScript<Response>(route: Route<Response>) {
	if (route.request().resourceType() !== "script") return route.fallback();
	try {
		const response = await route.fetch({ maxRedirects: 0, timeout: 0 });
		await route.fulfill({ response });
	} catch {
		// The server dropped the request, or the page closed during it.
		await route.abort().catch(() => undefined);
	}
}

/**
 * Fetches a Playwright browser's modules from Vitest's server through Node.
 * Chromium fails requests waiting for a connection with ERR_NETWORK_CHANGED when a
 * network interface changes, as it does whenever a container starts or stops. Module
 * graphs exceed Chromium's connections per host, so their requests wait.
 */
export function serveScriptsFromNode<Options extends object>(
	option: BrowserProviderOption<Options>,
): BrowserProviderOption<Options> {
	return {
		...option,
		providerFactory(project) {
			const provider = option.providerFactory(project);
			const openPage = provider.openPage.bind(provider);
			const served = new WeakSet<object>();
			provider.openPage = async (
				...[sessionId, url, options]: Parameters<BrowserProvider["openPage"]>
			) => {
				// Opening a page creates the session's context, which later pages reuse.
				// biome-ignore lint/plugin/noAboutBlankProblemType: a browser page, not a problem type
				await openPage(sessionId, "about:blank", options);
				const { context } = provider.getCommandsContext(sessionId);
				if (!isPlaywrightContext(context))
					throw new Error("Browser suites require the Playwright provider");
				if (!served.has(context)) {
					served.add(context);
					await context.route(`${new URL(url).origin}/**`, serveScript);
				}
				await openPage(sessionId, url, options);
			};
			return provider;
		},
	};
}
