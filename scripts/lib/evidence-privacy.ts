// Verification logs get attached to public pull requests, so they show only what
// is known to be safe. A secret in an address can have any shape.

const redacted = "<redacted>";
const publicSegments = [
	/^@?[a-z]{1,20}(?:[-_.][a-z]{1,20})*$/, // A route word or a plain handle.
	/^v\d+$/,
	/^(?:wlp|asset|source|candidate)_[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/,
	/^[\w-]{1,80}\.(?:jsx?|tsx?|css)$/,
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

/** The address without user info, query, fragment, or path parts that could be secret. */
export function evidenceUrl(address: string) {
	if (!URL.canParse(address)) return redacted;
	const url = new URL(address);
	return url.host
		? `${url.protocol}//${url.host}${evidencePath(url.pathname)}`
		: `${url.protocol}${redacted}`;
}

/** The text with every URL cleaned and every email address replaced. */
export function evidenceText(text: string) {
	return text
		.replace(
			/\b[a-z][a-z\d+.-]{0,20}:\/\/[^\s"'`<>]*[^\s"'`<>.,:;!?()[\]{}]/gi,
			evidenceUrl,
		)
		.replace(
			/[^\s"'`<>()/:=,;&@]{1,64}(?:@|%40)[\w.-]{1,255}\.[a-z]{2,}/gi,
			"<email>",
		);
}
