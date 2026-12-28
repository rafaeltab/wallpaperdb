import { stripVTControlCharacters } from "node:util";

// Verification evidence gets attached to public pull requests, so an address
// keeps only the parts that look public. A secret can have any other shape.

const redacted = "<redacted>";
const uuid = "[\\da-f]{8}(?:-[\\da-f]{4}){3}-[\\da-f]{12}";
const driveTime = "\\d{4}-\\d\\d-\\d\\dT\\d\\d-\\d\\d-\\d\\d-\\d{3}Z";
const name = `(?:${uuid}|[A-Z]?[a-z]{1,14}|\\d{1,4})`;
const names = `${name}(?:[-_]${name})*`;
// The one digit or short number of a name such as uploadV2 or createS3Client.
const camelCase =
	"[A-Za-z]?[a-z]{2,14}(?:[A-Z][a-z]{2,14}\\d{0,2}|[A-Z]\\d{1,2})+";
const constant = "[A-Z]{1,14}\\d{0,2}(?:_(?:[A-Z]{1,14}\\d{0,2}|\\d{1,4}))+";
// A commit, UUID, drive name, test ID or the name of a function or constant.
const publicWord = new RegExp(
	`^(?:[\\da-f]{40}|(?:${driveTime}-)?${names}|${camelCase}|${constant})$`,
);
const longWord = /(?<![\w-])[\w-]{24,}(?![\w-]|\.(?:[cm]?[jt]s|[jt]sx|css)\b)/g;
const word = "(?:[A-Z]?[a-z]{1,14}|e2e|ipv4|s3|t3)";
const sourceFile = "(?:[cm]?[jt]s|[jt]sx|css)";
const publicSegments = [
	new RegExp(`^(?:wlp|asset|source|candidate)_${uuid}$`),
	new RegExp(`^${driveTime}-${names}$`),
	new RegExp(`^@?${word}(?:[-_.+]${word})*$`), // A route word or a plain handle.
	/^v?\d{1,3}$/,
	new RegExp(`^[\\w-]{1,80}\\.${sourceFile}(?::\\d+){0,2}$`),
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
	return url.host || url.protocol === "file:"
		? `${url.protocol}//${url.host}${evidencePath(url.pathname)}`
		: `${url.protocol}${redacted}`;
}

const quotes = String.raw`(?:[\\"'\]]|%(?:25)*2[27])*`;
const separator = String.raw`${quotes}\s*(?:[:=]|%(?:25)*3[ad])\s*`;
// "Invalid credentials: user not found" is a message, not a secret.
const message = String.raw`(?<=\b(?:invalid|incorrect|wrong|bad|missing) )credentials?: (?:user|account|email|password) (?:is )?(?:not found|incorrect|invalid|required|missing)\b`;
const secretKey = String.raw`(?!${message})(?:(?:password|passwd|pwd|secret|token|api[-_]?key|credentials?|signature|session|jwt)|(?<![a-z])(?:pass|otp)(?![a-z]))[\w-]*`;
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
	[/\b(bearer(?:[ \t]|%20)+)(?!tokens?(?![.~+/-]*\w))[^\s"',;]+/gi, "$1"],
	[new RegExp(`(${secretKey}${separator})${secretValue}`, "gi"), "$1"],
	[
		new RegExp(
			// A quoted code of five digits is a PostgreSQL error.
			String.raw`((?<!(?:status|exit|error|closed?)[-_ ,]{0,2})code${separator}["'\\]*)(?:\d{4}|\d{6,8}|(?<!["'])\d{5})\b`,
			"gi",
		),
		"$1",
	],
	[/\beyJ[\w-]+(?:\.[\w-]+)+/g, ""],
	// Playwright's call log repeats what a journey typed.
	[
		/\b(fill|type|pressSequentially|insertText)\((?:(["'`])[\s\S]*?\2\)(?=[ \t]*(?:\n|$))|(["'`]).*\3.*\)|(?:[^"'`\n()]|\(\))+["'`].*\)|["'`][\s\S]*)/g,
		"$1(",
	],
	// A user name in a local path. The path of a web address can start with /home.
	[
		/((?:(?<!\b(?:http|ws)s?:\/\/[^\s"/]+)\/(?:home|Users)|\\(?:home|[Uu]sers)|\b[A-Za-z]:\/+users)[\\/]+)[^\\/\s"'<>]+/g,
		"$1",
	],
];

function isBasicCredential(value: string) {
	return (
		value.includes("%") ||
		(value.length >= 8 && /[\d=]|.[A-Z]/.test(value)) ||
		Buffer.from(value, "base64").includes(":")
	);
}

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
		.replace(
			/\b(basic(?:[ \t]|%20)+)((?:[\w+/=-]|%[\da-f]{2})+)/gi,
			(shown, label, value) =>
				isBasicCredential(value) ? `${label}${redacted}` : shown,
		)
		.replace(longWord, (word) =>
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
				/[^\s"'`<>()/:=,;&@][^\s"`<>()/:=,;&@]{0,63}(?:@(?!\dx\.(?:png|jpe?g|webp|avif|gif|svg)\b)|%(?:25)*40)(?:[\p{L}\p{N}.-]{1,255}\.\p{L}{2,}|[\p{L}\p{N}.-]{0,255}…)/giu,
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
