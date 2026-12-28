import { stripVTControlCharacters } from "node:util";

// Verification evidence gets attached to public pull requests, so an address
// keeps only the parts that look public. A secret can have any other shape.

const redacted = "<redacted>";
const publicId =
	/^(?:wlp|asset|source|candidate)_[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const publicSegments = [
	publicId,
	/^@?[A-Z]?[a-z]{1,14}(?:[-_.][A-Z]?[a-z]{1,14})*$/, // A route word or a plain handle.
	/^v?\d{1,3}$/,
	/^[\w-]{1,80}\.(?:jsx?|tsx?|css)(?::\d+){0,2}$/,
];

function evidencePath(pathname: string) {
	let secret = false;
	return pathname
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

// Each keeps the part that says what was left out.
const secrets: [RegExp, string][] = [
	[/\b((?:set-)?cookie|authorization)(["']?[ \t]*[:=][ \t]*)\S.*/gi, "$1$2"],
	[/\b(bearer[ \t]+)(?!tokens?\b)[^\s"',;]+/gi, "$1"],
	[/\b(Basic[ \t]+)(?=\S*[\dA-Z=])[\w+/=]{8,}/g, "$1"],
	[
		/((?:password|passwd|secret|token|api[-_]?key|credentials?|signature|session|jwt)[\w-]*[\\"'\]]*[ \t]*[:=][ \t]*)(?:\\+"[^"]*"|"(?:[^"\\]|\\.)*"|\\*'[^']*'|[^\s,;&"']+)/gi,
		"$1",
	],
	[/\beyJ[\w-]+(?:\.[\w-]+)+/g, ""],
	// Playwright's call log repeats what a journey typed.
	[
		/\b(fill|type|pressSequentially)\((?:"[\s\S]*?"\)(?=[ \t]*(?:\n|$))|.*\))/g,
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
			/\d/.test(word) && /[a-z]/i.test(word) && !publicId.test(word)
				? redacted
				: word,
		);
}

// Such as the rest of "1/1200" or "PNG/JPEG".
function isLabel(address: string, before = "") {
	return /\w/.test(before) && /^(?:\/[\w.%-]{1,5})+$/.test(address);
}

function withoutValues(text: string, values: Iterable<string>) {
	return [...values]
		.filter((value) => value.length > 3)
		.sort((a, b) => b.length - a.length)
		.reduce(
			(cleaned, value) =>
				cleaned
					.replaceAll(value, redacted)
					.replaceAll(JSON.stringify(value).slice(1, -1), redacted),
			text,
		);
}

export function evidenceText(
	text: string,
	privateValues: Iterable<string> = [],
) {
	return withoutSecrets(
		withoutValues(stripVTControlCharacters(text), privateValues)
			.replace(
				/(?:(?:\b[a-z][a-z\d+.-]{0,20}:)?\/|\b(?:data|blob):)[^\s"]*[^\s"'`<>.,:;!?()[\]{}]/gi,
				(address, offset: number, whole: string) =>
					isLabel(address, whole[offset - 1]) ? address : evidenceUrl(address),
			)
			.replace(
				/[^\s"'`<>()/:=,;&@][^\s"`<>()/:=,;&@]{0,63}(?:@|%(?:25)*40)[\p{L}\p{N}.-]{1,255}\.\p{L}{2,}/giu,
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
