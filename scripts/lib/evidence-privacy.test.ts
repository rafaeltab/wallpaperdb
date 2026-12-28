import { describe, expect, it } from "vitest";
import { functionalDetailTests } from "../test-tags.ts";
import {
	evidenceSnapshot,
	evidenceText,
	evidenceUrl,
} from "./evidence-privacy.ts";

const wallpaper = "wlp_0b0c1f4e-5c0e-4c57-9d3f-6a1f0c7a2b11";
const receipt = "q7Zt-3nVbX0aLw9KcRfYp2HsUe5MjGd8To1iNx4ByQk";

describe("evidence URLs", functionalDetailTests, () => {
	it.each([
		[
			"route words and public IDs",
			`http://localhost:8000/wallpaper/wallpapers/${wallpaper}`,
			`http://localhost:8000/wallpaper/wallpapers/${wallpaper}`,
		],
		[
			"script names",
			"http://localhost:8000/web/assets/index-Bx81_kQz.js",
			"http://localhost:8000/web/assets/index-Bx81_kQz.js",
		],
		[
			"source file names",
			"http://localhost:8000/web/src/components/user-menu.tsx?t=1",
			"http://localhost:8000/web/src/components/user-menu.tsx",
		],
		[
			"API versions and trailing slashes",
			"https://clerk.example/v1/client/",
			"https://clerk.example/v1/client/",
		],
	])("keep %s", (_, url, logged) => {
		expect(evidenceUrl(url)).toBe(logged);
	});

	it.each([
		[
			"the query string and fragment",
			"https://cdn.example/picture?X-Amz-Signature=abc#token=def",
			"https://cdn.example/picture",
		],
		[
			"user info",
			"https://ada:hunter2@storage.example/bucket",
			"https://storage.example/bucket",
		],
		[
			"a token in the path",
			`https://storage.example/signed/${receipt}/picture`,
			"https://storage.example/signed/<redacted>/picture",
		],
		[
			"a JSON Web Token",
			"https://api.example/verify/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl",
			"https://api.example/verify/<redacted>",
		],
		[
			"a session ID",
			"https://clerk.example/v1/client/sessions/sess_2abCDefGhIjKlMnOpQrStUvWxYz/tokens",
			"https://clerk.example/v1/client/sessions/<redacted>/tokens",
		],
		[
			"an encoded email address",
			"https://api.example/users/ada%40example.com",
			"https://api.example/users/<redacted>",
		],
		[
			"everything after an erasure receipt's route",
			"http://localhost:8000/web/Erasure-Status/looks-like-words/more",
			"http://localhost:8000/web/Erasure-Status/<redacted>/<redacted>",
		],
		[
			"a receipt that reads like route words",
			"http://localhost:8000/user/erasure-status/looks-like-words/more",
			"http://localhost:8000/user/erasure-status/<redacted>/<redacted>",
		],
		[
			"everything after an encoded part",
			"http://localhost:8000/user/erasure%2Dstatus/looks-like-words",
			"http://localhost:8000/user/<redacted>/<redacted>",
		],
		["inline data", "data:text/plain,ada@example.com", "data:<redacted>"],
		[
			"an object URL",
			"blob:http://localhost:8000/0b0c1f4e-5c0e-4c57-9d3f-6a1f0c7a2b11",
			"blob:<redacted>",
		],
		["text that is no URL", "ada@example.com", "<redacted>"],
	])("leave out %s", (_, url, logged) => {
		expect(evidenceUrl(url)).toBe(logged);
	});
});

describe("evidence text", functionalDetailTests, () => {
	it("cleans every URL and keeps the text around it", () => {
		expect(
			evidenceText(
				`Failed (https://a.example/x?token=1), then "wss://ada:pw@b.example/live#s".`,
			),
		).toBe(`Failed (https://a.example/x), then "wss://b.example/live".`);
	});

	it.each([
		[
			"a relative path",
			`Received: "/web/erasure-status/${receipt}"`,
			`Received: "/web/erasure-status/<redacted>"`,
		],
		[
			"a relative query and fragment",
			"at /web/upload?token=abc#def then stop",
			"at /web/upload then stop",
		],
		[
			"a query after an apostrophe",
			"fetch 'https://s.example/o'brien.png?signature=abc' blocked",
			"fetch 'https://s.example/<redacted>' blocked",
		],
		[
			"a query after an angle bracket",
			"https://s.example/a?b=<x>&token=abc",
			"https://s.example/a",
		],
		[
			"an address after a colour code",
			"\u001b[7mhttp://a.example/x?token=abc\u001b[27m",
			"http://a.example/x",
		],
		[
			"a bearer token",
			"sent Bearer abc.def to it",
			"sent Bearer <redacted> to it",
		],
		["basic credentials", "sent Basic YWRhOnB3", "sent Basic <redacted>"],
		[
			"an authorization header",
			"Authorization: Digest user=ada, x=1\nnext line",
			"Authorization: <redacted>\nnext line",
		],
		[
			"a bearer token that starts with token",
			"Bearer token-abc123xyz, Bearer token.abc",
			"Bearer <redacted>, Bearer <redacted>",
		],
		["short basic credentials", "Basic YTpi now", "Basic <redacted> now"],
		[
			"basic credentials without a capital or digit",
			"Basic ajpralpr",
			"Basic <redacted>",
		],
		["encoded basic credentials", "Basic YTpiYw%3D%3D", "Basic <redacted>"],
		[
			"basic credentials that were cut off",
			"Basic YWRhLmxvbmdl",
			"Basic <redacted>",
		],
		[
			"a value after a message about credentials",
			"Invalid credentials: correct horse",
			"Invalid credentials: <redacted>",
		],
		[
			"a user name in a file address",
			"at file:///home/ada/a.mjs:1:2 and http://a.example/@fs/home/ada/a.ts",
			"at file:///home/<redacted>/a.mjs:1:2 and http://a.example/@fs/home/<redacted>/a.ts",
		],
		[
			"a user name in an editor link",
			"vscode://file/home/ada/a.ts",
			"vscode://file/home/<redacted>/a.ts",
		],
		[
			"a one-time code of five digits",
			"Verification code: 49381",
			"Verification code: <redacted>",
		],
		["a user name that reads like a route", "/home/feed", "/home/<redacted>"],
		["text typed into a selector", `fill(input(), "abc")`, "fill(<redacted>)"],
		["lowercase basic credentials", "basic YWRhOnB3", "basic <redacted>"],
		[
			"a cookie in escaped JSON",
			String.raw`{\"n\":1,\"cookie\":\"sid=abc; b=c\"}`,
			String.raw`{\"n\":1,\"cookie\":<redacted>`,
		],
		[
			"an authorization header in escaped JSON",
			String.raw`{\"authorization\":\"Digest user=ada\"}`,
			String.raw`{\"authorization\":<redacted>`,
		],
		[
			"a cookie on the next line",
			"cookie:\n  sid=abc",
			"cookie:\n  <redacted>",
		],
		[
			"a secret with quotes escaped twice",
			String.raw`{\"token\":\"a\\\"b c\",\"id\":1}`,
			String.raw`{\"token\":<redacted>,\"id\":1}`,
		],
		[
			"a secret of several words",
			"password: two, words",
			"password: <redacted>",
		],
		["an encoded secret", "password%3Dabc%20def", "password%3D<redacted>"],
		[
			"an encoded secret in JSON",
			"%7B%22password%22%3A%22abc%22%7D",
			"%7B%22password%22%3A<redacted>",
		],
		[
			"a secret on the next line",
			"password:\n  abc\nend",
			"password:\n  <redacted>\nend",
		],
		[
			"short names of secrets",
			"pass=a\npwd: b\notp=c",
			"pass=<redacted>\npwd: <redacted>\notp=<redacted>",
		],
		[
			"a one-time code",
			`code: 493817, "code":"4938"`,
			`code: <redacted>, "code":"<redacted>"`,
		],
		["cookies", "Cookie: __session=abc; __client=def", "Cookie: <redacted>"],
		["a password", "password=hunter2&next=1", "password=<redacted>&next=1"],
		[
			"a quoted secret",
			`{"client_secret":"two words","id":1}`,
			`{"client_secret":<redacted>,"id":1}`,
		],
		[
			"a secret with escaped quotes",
			String.raw`{"password":"hunter\"two","id":1} or {\"token\":\"one two\"}`,
			`{"password":<redacted>,"id":1} or {\\"token\\":<redacted>}`,
		],
		[
			"a secret that holds its own quotes",
			`password: 'it's me now'\nand password: "two\nlines" now`,
			"password: <redacted>\nand password: <redacted>",
		],
		["a camel-case token", "refreshToken: 'abc'", "refreshToken: <redacted>"],
		[
			"a JSON Web Token",
			"got eyJhbGci.eyJzdWIi.c2lnbmF0 back",
			"got <redacted> back",
		],
		["a bare token", `got ${receipt} back`, "got <redacted> back"],
		[
			"a typed value in a Playwright call log",
			`locator.fill: Timeout\n  - fill("hunter "2")`,
			"locator.fill: Timeout\n  - fill(<redacted>)",
		],
		[
			"typed text of several lines",
			`- fill("line one\nline "two") now")\n  - retrying`,
			"- fill(<redacted>)\n  - retrying",
		],
		[
			"inserted text",
			`- keyboard.insertText("abc")`,
			"- keyboard.insertText(<redacted>)",
		],
		[
			"typed text of several lines in single quotes",
			"- fill('one (1)\ntwo')\n  - retrying",
			"- fill(<redacted>)\n  - retrying",
		],
		[
			"typed text of several lines with options",
			"- fill('one\ntwo', { force: true })",
			"- fill(<redacted>)",
		],
		[
			"a user name in a local path",
			"at /home/ada/src/index.ts and C:\\Users\\ada\\src",
			"at /home/<redacted>/src/index.ts and C:\\Users\\<redacted>\\src",
		],
		[
			"inline data",
			"load data:text/plain,secret now",
			"load data:<redacted> now",
		],
	])("cleans %s", (_, text, logged) => {
		expect(evidenceText(text)).toBe(logged);
	});

	it("keeps the position in a source file", () => {
		expect(evidenceText("at (http://a.example/src/client.ts?t=1:21:5)")).toBe(
			"at (http://a.example/src/client.ts)",
		);
		expect(evidenceText("at http://a.example/src/client.ts:21:5")).toBe(
			"at http://a.example/src/client.ts:21:5",
		);
	});

	it.each([
		["No user found for ada@example.com.", "No user found for <email>."],
		["o'brien@example.com left", "<email> left"],
		["ada@münchen.de left", "<email> left"],
		["ada%2540example.com left", "<email> left"],
		["ada@\u001b[7mexample\u001b[27m.com left", "<email> left"],
		["ada.love+test@mail.example.co.uk signed in", "<email> signed in"],
		["code to ada@example.c…</div>", "code to <email></div>"],
		["code to ada@…</div>", "code to <email></div>"],
		["value=ada%40example.com&next", "value=<email>&next"],
	])("replaces the email address in %s", (text, logged) => {
		expect(evidenceText(text)).toBe(logged);
	});

	it("replaces the values it is told are private", () => {
		expect(evidenceText("said hunter 2, not hunter", ["hunter 2"])).toBe(
			"said <redacted>, not hunter",
		);
		expect(
			evidenceText("at http://a.example/hunter/next and /hunter", ["hunter"]),
		).toBe("at http://a.example/<redacted>/next and /<redacted>");
	});

	it("replaces a private value that Playwright cut short", () => {
		expect(
			evidenceText("<div>code to jane.do…</div> for jane", [
				"jane.doe@example.com",
			]),
		).toBe("<div>code to <redacted></div> for jane");
	});

	it("replaces all of two private values that overlap", () => {
		expect(evidenceText("my hunter two", ["hunter two", "my hunter"])).toBe(
			"<redacted>",
		);
	});

	it("doesn't change text that is clean already", () => {
		const text = `GET ${evidenceUrl(`http://a.example/x/${receipt}/y`)} failed, password: <redacted>`;

		expect(evidenceText(text, ["redacted"])).toBe(text);
	});

	it.each([
		"upload 1/3 at 1920/1080, 50/50% or 3/1200",
		"Save/Cancel, PNG/JPEG and N/A",
		"commit e41fdce77e67d1324d99b2f94afa8808724b007d",
		"request 0b0c1f4e-5c0e-4c57-9d3f-6a1f0c7a2b11",
		"drive 2026-12-28T06-01-22-585Z-wrong-password-2",
		"/evidence/2026-12-28T06-01-22-585Z-profile",
		'getByTestId("upload-form-step-2-primary-input")',
		`getByTestId("candidate-card-${wallpaper}")`,
		"status code: 404, statusCode: 1234, code: ENOENT",
		"connection closed, code: 1006",
		"pass open upload, 3 passed: yes",
		"basic settings",
		"Basic authentication",
		"Send a bearer token. Then retry",
		"net::ERR_HTTP2_PROTOCOL_ERROR",
		"Content-Type: application/problem+json or image/svg+xml",
		"at file:///app/apps/web-e2e/src/auth-state.mts:12:3",
		"at run (/app/apps/web-e2e/a.mjs:1:2), /app/b.cts:3:4 and /app/c.cjs",
		"GET /v1/users/me and http://a.example/v1/users/me",
		"GET http://a.example/home/feed",
		`{"code":"23505"} or code: '23505'`,
		"icon@2x.png",
		"invalid type(string) expected number",
		"Array.fill(0)",
		"Invalid credentials: user not found",
		"missing VITE_S3_BUCKET_PUBLIC_URL",
		"uploadWallpaperV2Handler is not defined",
		"The bearer token is missing",
		"The password is too short",
		"Your session expired. Sign in again.",
		`showed ${wallpaper}`,
		"locator('sign-in-verification-code-input') not found",
	])("keeps %s", (text) => {
		expect(evidenceText(text)).toBe(text);
	});

	it("keeps Profile handles and package versions", () => {
		const text = "open @ada.lovelace or '@ada.lovelace' with vitest@5.0.2";

		expect(evidenceText(text)).toBe(text);
	});
});

describe("evidence snapshots", functionalDetailTests, () => {
	it("cleans names, values and links, and keeps the structure", () => {
		expect(
			evidenceSnapshot(
				[
					'- textbox "Password": hunter 2',
					"  - /placeholder: Enter your password",
					'- link "Receipt":',
					"  - /url: /web/erasure-status/abc?x=1",
					"- paragraph: Sent to ada@example.com",
				].join("\n"),
				["hunter 2"],
			),
		).toBe(
			[
				'- textbox "Password": <redacted>',
				"  - /placeholder: Enter your password",
				'- link "Receipt":',
				"  - /url: /web/erasure-status/<redacted>",
				"- paragraph: Sent to <email>",
			].join("\n"),
		);
	});
});
