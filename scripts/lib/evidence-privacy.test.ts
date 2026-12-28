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
		["cookies", "Cookie: __session=abc; __client=def", "Cookie: <redacted>"],
		["a password", "password=hunter2&next", "password=<redacted>&next"],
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
		["value=ada%40example.com&next", "value=<email>&next"],
	])("replaces the email address in %s", (text, logged) => {
		expect(evidenceText(text)).toBe(logged);
	});

	it("replaces the values it is told are private", () => {
		expect(evidenceText("said hunter 2, not hunter", ["hunter 2"])).toBe(
			"said <redacted>, not hunter",
		);
	});

	it.each([
		"upload 1/3 at 1920/1080, 50/50% or 3/1200",
		"Save/Cancel, PNG/JPEG and N/A",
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
