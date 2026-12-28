const privateFields = `input:is(
	[type="email"],
	[type="password"],
	[autocomplete~="email"],
	[autocomplete~="username"],
	[autocomplete~="current-password"],
	[autocomplete~="new-password"],
	[autocomplete~="one-time-code"],
	[value*="/erasure-status/"]
)`;

/** The page calls this function with each value typed into a private field. */
export const reportPrivateValue = "reportPrivateValue";

const styles = `
	${privateFields} { -webkit-text-security: disc !important; }
	::highlight(private) { color: transparent; background-color: gray; }
`;

// Runs in every page before its own scripts. It hides private fields, email
// addresses and erasure receipt links in the video and screenshots. A mutation
// observer runs before the browser paints, so no frame shows them.
export const maskPrivateData = `{
	const sheet = new CSSStyleSheet();
	sheet.replaceSync(${JSON.stringify(styles)});
	document.adoptedStyleSheets.push(sheet);
	addEventListener("input", ({ target }) => {
		if (target.matches?.(${JSON.stringify(privateFields)})) ${reportPrivateValue}(target.value);
	}, true);
	const highlight = new Highlight();
	CSS.highlights.set("private", highlight);
	new MutationObserver(() => {
		highlight.clear();
		const texts = document.createTreeWalker(document, NodeFilter.SHOW_TEXT);
		while (texts.nextNode()) {
			const node = texts.currentNode;
			if (!/@|erasure-status/.test(node.data) || node.parentNode.matches?.("script, style")) continue;
			for (const match of node.data.matchAll(/[^\\s@]{1,64}@[^\\s@]{1,255}|\\S{0,200}\\/erasure-status\\/\\S+/g))
				highlight.add(new StaticRange({
					startContainer: node,
					startOffset: match.index,
					endContainer: node,
					endOffset: match.index + match[0].length,
				}));
		}
	}).observe(document, { childList: true, subtree: true, characterData: true });
}`;
