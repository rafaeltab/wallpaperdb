import type { BrowserProvider, BrowserProviderOption } from "vitest/node";

interface Request {
	method(): string;
	resourceType(): string;
}

interface Route<Response> {
	request(): Request;
	fetch(options: { maxRedirects: number; timeout: number }): Promise<Response>;
	fulfill(options: { response: Response }): Promise<void>;
	fallback(): Promise<void>;
	abort(): Promise<void>;
}

interface PlaywrightContext {
	grantPermissions(
		permissions: string[],
		options: { origin: string },
	): Promise<void>;
	route(
		url: string,
		handler: <Response>(route: Route<Response>) => Promise<void>,
	): Promise<unknown>;
}

function isPlaywrightContext(context: unknown): context is PlaywrightContext {
	return typeof context === "object" && context !== null && "route" in context;
}

function isServedFromNode(request: Request) {
	const type = request.resourceType();
	return (
		type === "document" ||
		type === "script" ||
		(type === "fetch" && request.method() === "GET")
	);
}

async function serveFromNode<Response>(route: Route<Response>) {
	if (!isServedFromNode(route.request())) return route.fallback();
	try {
		const response = await route.fetch({ maxRedirects: 0, timeout: 0 });
		await route.fulfill({ response });
	} catch {
		// The server dropped the request, or the page closed during it.
		await route.abort().catch(() => undefined);
	}
}

/**
 * Fetches a Playwright browser's pages, modules and fixtures from Vitest's server through Node.
 * Chromium fails requests waiting for a connection with ERR_NETWORK_CHANGED when a
 * network interface changes, as it does whenever a container starts or stops.
 */
export function serveBrowserFromNode<Options extends object>(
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
					const { origin } = new URL(url);
					// Chromium cannot tell that a page served from Node is local.
					await context.grantPermissions(["local-network-access"], { origin });
					await context.route(`${origin}/**`, serveFromNode);
				}
				await openPage(sessionId, url, options);
			};
			return provider;
		},
	};
}
