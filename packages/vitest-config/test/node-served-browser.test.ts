import { describe, expect, it } from "vitest";
import type { BrowserProviderOption } from "vitest/node";
import { serveBrowserFromNode } from "../src/node-served-browser.ts";

const detail = {
	tags: [
		"scope/detail",
		"boundary/unit",
		"type/functional",
		"technique/example-based",
	],
};

const url = "http://localhost:63315/__vitest_test__/?sessionId=one";

function controlledProvider(contexts: Record<string, object>) {
	const visits: string[] = [];
	const option: BrowserProviderOption = {
		name: "controlled",
		options: {},
		serverFactory: () => Promise.reject(new Error("unused")),
		providerFactory: () => ({
			name: "controlled",
			supportsParallelism: true,
			getCommandsContext: (sessionId) => ({ context: contexts[sessionId] }),
			openPage: async (_sessionId, visited) => {
				visits.push(visited);
			},
			close: () => undefined,
		}),
	};
	const provider = serveBrowserFromNode(option).providerFactory(
		Object.create(null),
	);
	return { provider, visits };
}

interface ControlledRoute {
	request: () => { method: () => string; resourceType: () => string };
	fetch: () => Promise<string>;
	fulfill: (options: { response: string }) => Promise<void>;
	fallback: () => Promise<void>;
	abort: () => Promise<void>;
}

async function outcomeOf(request: string, fetch: () => Promise<string>) {
	const [method = "", type = ""] = request.split(" ");
	const outcomes: string[] = [];
	const { provider } = controlledProvider({
		one: {
			grantPermissions: async () => undefined,
			route: (
				_pattern: string,
				handler: (route: ControlledRoute) => Promise<void>,
			) =>
				handler({
					request: () => ({ method: () => method, resourceType: () => type }),
					fetch,
					fulfill: async ({ response }) => void outcomes.push(response),
					fallback: async () => void outcomes.push("left to the browser"),
					abort: async () => void outcomes.push("failed"),
				}),
		},
	});
	await provider.openPage("one", url, { parallel: false });
	return outcomes;
}

describe("browser requests served from Node", detail, () => {
	it("routes the server's requests once, before the page loads", async () => {
		const routed: string[] = [];
		const { provider, visits } = controlledProvider({
			one: {
				grantPermissions: async () => undefined,
				route: async (pattern: string) => {
					routed.push(`${pattern} after ${visits.join()}`);
				},
			},
		});

		await provider.openPage("one", url, { parallel: false });
		await provider.openPage("one", url, { parallel: false });

		expect(routed).toEqual(["http://localhost:63315/** after about:blank"]);
		expect(visits).toEqual(["about:blank", url, "about:blank", url]);
	});

	it.for(["GET document", "GET script", "GET fetch"])(
		"answers a %s request with the server's response",
		async (request) => {
			expect(await outcomeOf(request, async () => "module")).toEqual([
				"module",
			]);
		},
	);

	it("fails a script the server drops, without asking again", async () => {
		let requests = 0;
		const drop = () => {
			requests++;
			return Promise.reject(new Error("reset"));
		};

		expect(await outcomeOf("GET script", drop)).toEqual(["failed"]);
		expect(requests).toBe(1);
	});

	it.for(["POST fetch", "GET image", "GET eventsource"])(
		"leaves a %s request to the browser",
		async (request) => {
			expect(await outcomeOf(request, async () => "module")).toEqual([
				"left to the browser",
			]);
		},
	);

	it("rejects a provider without Playwright contexts", async () => {
		const { provider } = controlledProvider({ one: {} });

		await expect(
			provider.openPage("one", url, { parallel: false }),
		).rejects.toThrow("Browser suites require the Playwright provider");
	});
});
