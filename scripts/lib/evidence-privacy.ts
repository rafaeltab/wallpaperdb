import { stripVTControlCharacters } from "node:util";

// Verification evidence gets attached to public pull requests, so an address
// keeps only the parts that look public. A secret can have any other shape.

const redacted = "<redacted>";
const uuid = "[\\da-f]{8}(?:-[\\da-f]{4}){3}-[\\da-f]{12}";
const driveTime = "\\d{4}-\\d\\d-\\d\\dT\\d\\d-\\d\\d-\\d\\d-\\d{3}Z";
const name = `(?:${uuid}|[A-Z]?[a-z]{1,14}|\\d{1,4})`;
const names = `${name}(?:[-_]${name})*`;
// A commit, UUID, drive name or test ID.
const publicWord = new RegExp(`^(?:[\\da-f]{40}|(?:${driveTime}-)?${names})$`);
const publicSegments = [
	new RegExp(`^(?:wlp|asset|source|candidate)_${uuid}$`),
	new RegExp(`^${driveTime}-${names}$`),
	/^@?[A-Z]?[a-z]{1,14}(?:[-_.][A-Z]?[a-z]{1,14})*$/, // A route word or a plain handle.
	/^v?\d{1,3}$/,
	/^[\w-]{1,80}\.(?:jsx?|tsx?|css)(?::\d+){0,2}$/,
	/^<redacted>$/, // Cleaned before.
];

function evidencePath(pathname: string) {
	let secret = false;
	return pathname
		.replaceAll(encodeURI(redacted), redacted)
		.split("/")
		.map((segment) => {
			const shown =
				segment === "" ||
				(!secret && publicSegments.some((shape) => shape.test(segment)));
			// Whoever has an erasure receipt's address can read the receipt. An encoded
			// segment can hide that route.
			secret ||= /%|^erasure-status$/i.test(segment);
			return shown ? segment : redacted;
		})
		.join("/");
}

export function evidenceUrl(address: string) {
	if (address.startsWith("/")) return evidencePath(address.split(/[?#]/)[0]);
	if (!URL.canParse(address)) return redacted;
	const url = new URL(address);
	return url.host
		? `${url.protocol}//${url.host}${evidencePath(url.pathname)}`
		: `${url.protocol}${redacted}`;
}

const quotes = String.raw`(?:[\\"'\]]|%(?:25)*2[27])*`;
const separator = String.raw`${quotes}\s*(?:[:=]|%(?:25)*3[ad])\s*`;
const secretKey = String.raw`(?:(?:password|passwd|pwd|secret|token|api[-_]?key|credentials?|signature|session|jwt)|(?<![a-z])(?:pass|otp)(?![a-z]))[\w-]*`;
// A quoted value ends at a quote with as many backslashes as the first. If more
// text follows, that quote can be part of the value, so the rest of the line
// goes too. Without quotes, a value can hold spaces.
const quotedValue = String.raw`(?:(\\+)(["'])[\s\S]*?(?<!\\)\2\3|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')(?:(?=[ \t]*(?:[,;})\]&\n]|$))|.*)`;
const secretValue = String.raw`(?:${quotedValue}|\S.*?(?=&[\w-]+=|\n|$))`;

// Each keeps the part that says what was left out.
const secrets: [RegExp, string][] = [
	[
		new RegExp(
			String.raw`\b((?:set-)?cookie|authorization)(${separator})\S.*`,
			"gi",
		),
		"$1$2",
	],
	[/\b(bearer(?:[ \t]|%20)+)(?!tokens?\b)[^\s"',;]+/gi, "$1"],
	[/\b([Bb][Aa][Ss][Ii][Cc](?:[ \t]|%20)+)(?=\S*[\dA-Z=])[\w+/=]{8,}/g, "$1"],
	[new RegExp(`(${secretKey}${separator})${secretValue}`, "gi"), "$1"],
	[
		new RegExp(
			String.raw`((?<!(?:status|exit|error|closed?)[-_ ,]{0,2})code${separator}["'\\]*)\d{4,8}\b`,
			"gi",
		),
		"$1",
	],
	[/\beyJ[\w-]+(?:\.[\w-]+)+/g, ""],
	// Playwright's call log repeats what a journey typed.
	[
		/\b(fill|type|pressSequentially|insertText)\((?:(["'`])[\s\S]*?\2\)(?=[ \t]*(?:\n|$))|(["'`]).*\3.*\)|[^"'`\n].*\)|["'`][\s\S]*)/g,
		"$1(",
	],
	[/([\\/](?:home|users)[\\/]+)[^\\/\s"'<>]+/gi, "$1"],
];

function withoutSecrets(text: string) {
	return secrets
		.reduce(
			(cleaned, [shape, label]) =>
				cleaned.replace(
					shape,
					`${label}${redacted}${label.endsWith("(") ? ")" : ""}`,
				),
			text,
		)
		.replace(/(?<![\w-])[\w-]{24,}(?![\w-]|\.(?:jsx?|tsx?|css)\b)/g, (word) =>
			/\d/.test(word) && /[a-z]/i.test(word) && !publicWord.test(word)
				? redacted
				: word,
		);
}

// Such as the rest of "1/1200" or "PNG/JPEG".
function isLabel(address: string, before = "") {
	return /\w/.test(before) && /^(?:\/[\w.%-]{1,5})+$/.test(address);
}

// Playwright cuts long page text short and ends it with "…".
function shapesOf(value: string) {
	const cut = Array.from(
		{ length: Math.min(value.length, 64) - 3 },
		(_, at) => `${value.slice(0, at + 4)}…`,
	);
	return [value, JSON.stringify(value).slice(1, -1), ...cut];
}

function withoutValues(text: string, values: Iterable<string>) {
	const hidden = new Uint8Array(text.length);
	const shapes = [...values]
		.filter((value) => value.length > 3)
		.flatMap(shapesOf);
	for (const shape of [redacted, ...shapes])
		for (
			let at = text.indexOf(shape);
			at >= 0;
			at = text.indexOf(shape, at + 1)
		)
			hidden.fill(1, at, at + shape.length);
	return text.replace(/[\s\S]/g, (character, at: number) => {
		if (!hidden[at]) return character;
		return hidden[at - 1] ? "" : redacted;
	});
}

export function evidenceText(
	text: string,
	privateValues: Iterable<string> = [],
) {
	return withoutSecrets(
		withoutValues(stripVTControlCharacters(text), privateValues)
			.replace(
				/(?:(?:\b[a-z][a-z\d+.-]{0,20}:)?\/|\b(?:data|blob):)[^\s"]*(?:(?<=<redacted)>|[^\s"'`<>.,:;!?()[\]{}])/gi,
				(address, offset: number, whole: string) =>
					isLabel(address, whole[offset - 1]) ? address : evidenceUrl(address),
			)
			.replace(
				/[^\s"'`<>()/:=,;&@][^\s"`<>()/:=,;&@]{0,63}(?:@|%(?:25)*40)(?:[\p{L}\p{N}.-]{1,255}\.\p{L}{2,}|[\p{L}\p{N}.-]{0,255}…)/giu,
				"<email>",
			),
	);
}

export function evidenceSnapshot(
	snapshot: string,
	privateValues: Iterable<string>,
) {
	return snapshot.replace(
		/^([ \t]*- \/\w+:)?(.*)$/gm,
		(_, property = "", text) =>
			`${property}${evidenceText(text, privateValues)}`,
	);
}
