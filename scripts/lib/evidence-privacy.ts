import { stripVTControlCharacters } from "node:util";

// Verification logs get attached to public pull requests, so an address keeps
// only the parts that look public. A secret can have any other shape.

const redacted = "<redacted>";
const publicSegments = [
	/^@?[a-z]{1,14}(?:[-_.][a-z]{1,14})*$/, // A route word or a plain handle.
	/^v\d+$/,
	/^(?:wlp|asset|source|candidate)_[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/,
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

export function evidenceEmails(text: string) {
	return text.replace(
		/[^\s"'`<>()/:=,;&@][^\s"`<>()/:=,;&@]{0,63}(?:@|%(?:25)*40)[\p{L}\p{N}.-]{1,255}\.\p{L}{2,}/giu,
		"<email>",
	);
}

export function evidenceText(text: string) {
	return evidenceEmails(
		stripVTControlCharacters(text).replace(
			/(?:(?:\b[a-z][a-z\d+.-]{0,20}:)?\/|\b(?:data|blob):)[^\s"]*[^\s"'`<>.,:;!?()[\]{}]/gi,
			evidenceUrl,
		),
	);
}
