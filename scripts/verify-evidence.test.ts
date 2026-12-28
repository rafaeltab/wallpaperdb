import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
	driveJourney,
	fixture,
	recordStack,
	runJourney,
	startReadyServer,
} from "./test-fixtures/verify-stack.ts";
import { commandTests } from "./test-tags.ts";

describe("verification evidence", commandTests, () => {
	test("drive logs failed requests and responses from status 400", async (t) => {
		const f = await fixture(t);

		const { log } = await driveJourney(
			t,
			f,
			`const request = (method, url, errorText) => ({
				method: () => method, url: () => url, failure: () => ({ errorText }),
			});
			const response = (status, url) => ({
				status: () => status, url: () => url, request: () => request("GET", url),
			});
			export default async ({ context }) => {
				context.emit("requestfailed", request("PUT", "https://ada:pw@storage.example/upload?signature=abc#part", "net::ERR_FAILED"));
				context.emit("response", response(400, "http://localhost/user/erasure-status/receipt?page=1"));
				context.emit("requestfailed", request("GET", "http://localhost/web/a", "blocked for ada@example.com, Bearer opaque"));
				context.emit("requestfailed", request("GET", "data:text/plain,two words", "net::ERR_FAILED"));
				context.emit("response", response(399, "http://localhost/redirected"));
			};`,
		);

		expect(log).toContain(
			" request failed PUT https://storage.example/upload net::ERR_FAILED\n",
		);
		expect(log).toContain(
			" response 400 GET http://localhost/user/erasure-status/<redacted>\n",
		);
		expect(log).toContain(
			" request failed GET http://localhost/web/a blocked for <email>, Bearer <redacted>\n",
		);
		expect(log).toContain(
			" request failed GET data:<redacted> net::ERR_FAILED\n",
		);
		expect(log).not.toContain("redirected");
	});

	test("drive leaves no session on disk when the browser fails after sign-in", async (t) => {
		const f = await fixture(t);
		await recordStack(f);
		f.installFakePlaywright();
		const env = f.installFakeSignIn();
		await startReadyServer(t, f.ports[0]);
		const oldSession = join(f.stateFile, "../auth.json");
		writeFileSync(oldSession, "left by an older version");

		const run = await f.verify(["drive", "journey.mjs"], {
			...env,
			FAKE_REFUSE_SESSION: "1",
		});

		expect(run.status).toBe(1);
		expect(run.stderr).toContain("Refused signed-in-session");
		expect(existsSync(oldSession)).toBe(false);
		const files = readdirSync(f.home, { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => entry.name);
		expect(files).toEqual(["state.json"]);
	});

	test("drive keeps email addresses and secret URL parts out of its text evidence", async (t) => {
		const f = await fixture(t);

		const { log, result } = await driveJourney(
			t,
			f,
			`const text = "Rejected ada@example.com at https://api.example/me?token=abc";
			export default async ({ page, step }) => {
				page.emit("console", { type: () => "error", text: () => text });
				page.emit("pageerror", new Error(text));
				await step("fail", async () => { throw new Error(text); });
			};`,
		);

		const cleaned = "Rejected <email> at https://api.example/me";
		expect(log).toContain(` console.error ${cleaned}\n`);
		expect(log).toContain(` pageerror ${cleaned}\n`);
		expect(log).toContain(` FAIL ${cleaned}\n`);
		expect(result.error).toBe(cleaned);
		expect(result.journey).toBe("journey.mjs");
	});

	test("a failed sign-in prints no credentials, closes the browser and leaves no folder", async (t) => {
		const f = await fixture(t);
		await recordStack(f);
		f.installFakePlaywright();
		const env = f.installFakeSignIn();
		await startReadyServer(t, f.ports[0]);

		for (const value of ["ada@example.com", "hunter2"]) {
			const run = await f.verify(["drive", "journey.mjs"], {
				...env,
				FAKE_REFUSE_INPUT: value,
			});

			expect(run.status).toBe(1);
			expect(run.stderr).toContain("Can't type <redacted> here");
			expect(run.stdout + run.stderr).not.toContain(value);
			expect(run.stdout).toContain("browser closed");
			expect(existsSync(f.evidence)).toBe(false);
		}
	});

	test("a drive refused before it starts still removes an old session", async (t) => {
		const f = await fixture(t);
		const oldSession = join(f.stateFile, "../auth.json");
		mkdirSync(join(oldSession, ".."), { recursive: true });
		writeFileSync(oldSession, "left by an older version");

		const run = await f.verify(["drive", "journey.mjs"]);

		expect(run.stderr).toContain("No verification stack recorded");
		expect(existsSync(oldSession)).toBe(false);
	});

	test.for(["null", '{ path: async () => { throw new Error("no video"); } }'])(
		"a drive without a video still writes its result: %s",
		async (video, t) => {
			const { run, result, files } = await driveJourney(
				t,
				await fixture(t),
				`export default async ({ page }) => { page.video = () => (${video}); };`,
			);

			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toContain("PASSED evidence:");
			expect(result.status).toBe("passed");
			expect(files).not.toContain("journey.webm");
		},
	);

	test("a missing browser prints no local user name", async (t) => {
		const f = await fixture(t);
		await recordStack(f);
		f.installRealPlaywright();
		await startReadyServer(t, f.ports[0]);

		const run = await f.verify(["drive", "journey.mjs", "--anonymous"], {
			PLAYWRIGHT_BROWSERS_PATH: "/home/ada/browsers",
		});

		expect(run.status).toBe(1);
		expect(run.stderr).toContain(
			"Executable doesn't exist at /home/<redacted>/",
		);
		expect(run.stderr).not.toContain("ada");
	});

	test("a journey file named after a private value doesn't name the evidence", async (t) => {
		const f = await fixture(t);
		await recordStack(f);
		f.installFakePlaywright();
		await startReadyServer(t, f.ports[0]);

		const run = await f.verify([
			"drive",
			join(f.root, "ada@example.com.mjs"),
			"--anonymous",
		]);

		expect(run.stdout).toContain("FAILED evidence:");
		expect(run.stdout + run.stderr).not.toContain("ada@");
		expect(readdirSync(f.evidence)[0]).toMatch(/Z-journey$/);
	});

	test("drive --anonymous runs a passing journey and records evidence", async (t) => {
		const { run, directory, log, result } = await driveJourney(
			t,
			await fixture(t),
			`export default async ({ page, step, capture }) => {
				page.emit("console", { type: () => "error", text: () => "boom" });
				page.emit("pageerror", new Error("page boom"));
				await step("open page", async () => {});
				await capture("opened");
			};`,
		);

		expect(run.status, run.stderr).toBe(0);
		expect(run.stdout).toContain("PASSED evidence:");
		expect(existsSync(join(directory, "journey.webm"))).toBe(true);
		expect(existsSync(join(directory, "opened.png"))).toBe(true);
		expect(existsSync(join(directory, "opened.aria.yml"))).toBe(true);
		expect(existsSync(join(directory, "final.png"))).toBe(true);
		expect(existsSync(join(directory, "trace.zip"))).toBe(false);
		expect(log).toContain("console.error boom");
		expect(log).toContain("pageerror page boom");
		expect(result.status).toBe("passed");
		expect(result.anonymous).toBe(true);
	});

	test("drive keeps a trace only on request, and never with the evidence", async (t) => {
		const f = await fixture(t);

		const { run, directory } = await driveJourney(
			t,
			f,
			"export default async () => {};",
			["--anonymous", "--trace"],
			{ VERIFY_HOME: `${f.home}/` },
		);

		expect(readdirSync(f.traces)).toHaveLength(1);
		expect(run.stdout).toContain("Never attach or share this trace");
		expect(
			readdirSync(directory).filter((name) => name.endsWith(".zip")),
		).toEqual([]);
	});

	test("drive --anonymous captures failure evidence and exits 1 when a journey throws", async (t) => {
		const { run, directory, result } = await driveJourney(
			t,
			await fixture(t),
			`export default async ({ step }) => {
				await step("explode", async () => { throw new Error("assertion failed"); });
			};`,
		);

		expect(run.status).toBe(1);
		expect(run.stdout).toContain("FAILED evidence:");
		expect(existsSync(join(directory, "failure.png"))).toBe(true);
		expect(existsSync(join(directory, "journey.webm"))).toBe(true);
		expect(result.status).toBe("failed");
		expect(result.error).toContain("assertion failed");
	});
});

// Monospace text and equal lengths, so only readable text can change the picture.
const privatePage = `<!doctype html><style>* { font: 16px monospace }</style>
<input id="public" size="90" aria-label="Title">
<input id="email" type="email" aria-label="Email">
<input id="password" type="password" aria-label="Password">
<input id="shown-password" type="text" autocomplete="new-password" aria-label="Shown password">
<input id="code" autocomplete="one-time-code" aria-label="Code">
<div id="receipt"></div>
<p id="sent"></p>
<a id="link" href="/">link</a>`;

describe("private data in a real browser", {
	...commandTests,
	timeout: 60_000,
}, () => {
	test("a signed-in journey starts with the session, and its log hides the credentials", async (t) => {
		const f = await fixture(t);
		await recordStack(f);
		f.installRealPlaywright();
		const env = f.installFakeSignIn();
		await startReadyServer(
			t,
			f.ports[0],
			`<!doctype html><input data-testid="sign-in-email-input">
			<input data-testid="sign-in-password-input">
			<button data-testid="sign-in-submit-button">Sign in</button>
			<script>document.querySelector("button").onclick = () => {
				document.cookie = "session=" + [...document.querySelectorAll("input")].map((input) => input.value.length).join("-") + ";path=/";
				localStorage.setItem("signed", "in");
				location.href = "/web/";
			};</script>`,
		);

		const { result, log, run } = await runJourney(
			f,
			`export default async ({ page, expect, step }) => {
				await page.goto("/web/");
				expect(await page.evaluate(() => document.cookie + localStorage.getItem("signed"))).toBe("session=15-7in");
				await step("account ada@example.com with hunter2", async () => {});
			};`,
			[],
			env,
		);

		expect(result.status, result.error).toBe("passed");
		expect(result.anonymous).toBe(false);
		expect(log).toContain(" step account <redacted> with <redacted>\n");
		expect(run.stdout + run.stderr).not.toMatch(/hunter2|ada@/);
	});

	test("a promise that the journey doesn't await fails the drive without private values", async (t) => {
		const f = await fixture(t);
		await recordStack(f);
		f.installRealPlaywright();
		await startReadyServer(t, f.ports[0], privatePage);

		const { run, result, files } = await runJourney(
			f,
			`export default async ({ page }) => {
				await page.goto("/web/");
				page.waitForResponse("**/never?email=ada@example.com");
			};`,
		);

		expect(run.status).toBe(1);
		expect(run.stdout).toContain("FAILED evidence:");
		expect(run.stdout + run.stderr).not.toMatch(/ada@|node_modules/);
		expect(result.status).toBe("failed");
		expect(files).toContain("journey.webm");
	});

	test("a journey that can't be loaded still has a result", async (t) => {
		const f = await fixture(t);
		await recordStack(f);
		f.installRealPlaywright();
		await startReadyServer(t, f.ports[0], privatePage);

		const { run, result } = await runJourney(f, 'import "./missing.mjs";');

		expect(run.status).toBe(1);
		expect(run.stdout).toContain("FAILED evidence:");
		expect(result.status).toBe("failed");
		expect(result.error).toContain("Cannot find module");
	});

	test("a journey that closes its page still has a result", async (t) => {
		const f = await fixture(t);
		await recordStack(f);
		f.installRealPlaywright();
		await startReadyServer(t, f.ports[0], privatePage);

		const { run, result, log } = await runJourney(
			f,
			`export default async ({ page }) => {
				await page.goto("/web/");
				await page.close();
			};`,
		);

		expect(run.status, run.stderr).toBe(0);
		expect(result.status).toBe("passed");
		expect(log).toContain(" capture failed ");
	});

	test("screenshots look the same whatever private value the page shows", async (t) => {
		const f = await fixture(t);
		await recordStack(f);
		f.installRealPlaywright();
		await startReadyServer(t, f.ports[0], privatePage);

		const { result } = await runJourney(
			f,
			`export default async ({ page, expect }) => {
				const show = async (title, letter) => {
					const receipt = "http://localhost/web/erasure-status/" + letter.repeat(43);
					await page.locator("#public").fill(title);
					await page.locator("#email").fill(letter + "@example.com");
					await page.locator("#password").fill(letter.repeat(9));
					await page.locator("#shown-password").fill(letter.repeat(9));
					await page.locator("#code").fill(letter.repeat(6));
					await page.evaluate(([letter, receipt]) => {
						document.querySelector("#receipt").innerHTML = '<input size="90" value="' + receipt + '">';
						document.querySelector("#sent").textContent = "Sent to " + letter + "@example.com. Enter it";
						document.querySelector("#link").textContent = receipt;
					}, [letter, receipt]);
					return page.screenshot();
				};
				await page.goto("/web/");
				const first = await show("Title", "a");
				expect((await show("Title", "b")).equals(first)).toBe(true);
				expect((await show("Other", "b")).equals(first)).toBe(false);
			};`,
		);

		expect(result.error).toBeUndefined();
		expect(result.status).toBe("passed");
	});

	test("private values set by a script after load stay hidden", async (t) => {
		const f = await fixture(t);
		await recordStack(f);
		f.installRealPlaywright();
		await startReadyServer(t, f.ports[0], privatePage);

		const { result, log } = await runJourney(
			f,
			`export default async ({ page, expect, step }) => {
				const show = async (letter) => {
					await page.evaluate((letter) => {
						document.querySelector("#public").value = "http://localhost/web/Erasure-Status/" + letter.repeat(9);
						document.querySelector("#shown-password").value = letter.repeat(9);
						document.querySelector("#sent").textContent = "/web/Erasure-Status/" + letter.repeat(9);
					}, letter);
					return page.screenshot();
				};
				await page.goto("/web/");
				const first = await show("a");
				expect((await show("b")).equals(first)).toBe(true);
				await page.evaluate(() => { document.querySelector("#public").value = "Title"; });
				await expect(page.locator("#public")).not.toHaveAttribute("data-private");
				await step("saw bbbbbbbbb", async () => {});
			};`,
		);

		expect(result.status, result.error).toBe("passed");
		expect(log).toContain(" step saw <redacted>\n");
	});

	test("only the video of the journey's own page is evidence", async (t) => {
		const f = await fixture(t);
		await recordStack(f);
		f.installRealPlaywright();
		await startReadyServer(t, f.ports[0], privatePage);
		const videos = join(f.root, "videos");
		mkdirSync(videos);

		const { result, directory } = await runJourney(
			f,
			`export default async ({ page, context }) => {
				await page.goto("/web/");
				const opened = context.waitForEvent("page");
				await page.evaluate(() => { open("/web/"); });
				await (await opened).locator("#email").fill("ada@example.com");
			};`,
			undefined,
			{ TMPDIR: videos },
		);

		expect(result.status, result.error).toBe("passed");
		expect(
			readdirSync(directory).filter((name) => name.endsWith(".webm")),
		).toEqual(["journey.webm"]);
		expect(readdirSync(videos)).toEqual([]);
	});

	test("typing one key at a time hides the typed value, not each start of it", async (t) => {
		const f = await fixture(t);
		await recordStack(f);
		f.installRealPlaywright();
		await startReadyServer(t, f.ports[0], privatePage);

		const { result, log } = await runJourney(
			f,
			`export default async ({ page, step }) => {
				await page.goto("/web/");
				await page.locator("#shown-password").pressSequentially("username");
				await step("user typed username", async () => {});
				await page.locator("#code").pressSequentially("test");
				await page.locator("#public").focus();
				await page.locator("#code").press("End");
				await page.locator("#code").pressSequentially("ing");
				await step("a test of testing the testi", async () => {});
			};`,
		);

		expect(result.status, result.error).toBe("passed");
		expect(log).toContain(" step user typed <redacted>\n");
		expect(log).toContain(" step a <redacted> of <redacted> the <redacted>i\n");
	});

	test("a page with long unbroken text stays usable", async (t) => {
		const f = await fixture(t);
		await recordStack(f);
		f.installRealPlaywright();
		const long = `${"a".repeat(200_000)}@`;
		await startReadyServer(
			t,
			f.ports[0],
			`<p id="count"></p><p hidden>${long}</p><script>"${long}"</script>`,
		);

		const { result } = await runJourney(
			f,
			`export default async ({ page, expect }) => {
				await page.goto("/web/");
				for (const count of ["1", "2", "3"])
					await page.locator("#count").evaluate((node, text) => { node.textContent = text; }, count);
				await expect(page.locator("#count")).toHaveText("3");
			};`,
		);

		expect(result.status, result.error).toBe("passed");
	});

	test("text evidence of a failed sign-in holds none of the typed values", async (t) => {
		const f = await fixture(t);
		await recordStack(f);
		f.installRealPlaywright();
		await startReadyServer(t, f.ports[0], privatePage);

		const { log, result, snapshot, directory } = await runJourney(
			f,
			`export default async ({ page, step }) => {
				await page.goto("/web/");
				await page.locator("#email").fill("ada@example.com");
				await page.locator("#password").fill("hunter two");
				await page.locator("#code").fill("493817");
				await page.locator("#link").evaluate((link) => {
					link.href = "/web/erasure-status/receipt-token";
				});
				await step("sign in", async () => {
					await page.locator("#public").evaluate((field) => { field.disabled = true; });
					await page.evaluate(() => console.error("Rejected hunter two for Bearer opaque"));
					await page.locator("#public").fill("typed too early", { timeout: 200 });
				});
			};`,
		);

		expect(result.status).toBe("failed");
		expect(snapshot).toContain('textbox "Password": <redacted>');
		expect(snapshot).toContain("- /url: /web/erasure-status/<redacted>");
		const evidence = log + JSON.stringify(result) + snapshot;
		expect(evidence).not.toMatch(
			/ada@|hunter|493817|receipt-token|opaque|typed too early/,
		);
		expect(evidence).not.toContain(f.root);
		expect(readdirSync(directory).sort()).toEqual([
			"failure.aria.yml",
			"failure.png",
			"journey.webm",
			"result.json",
			"steps.log",
		]);
	});
});
