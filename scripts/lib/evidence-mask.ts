const privateFields = `input:is(
	[type="email"],
	[type="password"],
	[autocomplete~="email"],
	[autocomplete~="username"],
	[autocomplete~="current-password"],
	[autocomplete~="new-password"],
	[autocomplete~="one-time-code"],
	[value*="/erasure-status/" i],
	[data-private]
)`;

/**
 * The page calls this function with each value of a private field, and with the
 * value it replaces while someone types one character after another.
 */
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
	const typing = new WeakMap();
	const protect = (field, typed) => {
		const { value } = field;
		field.toggleAttribute("data-private", /\\/erasure-status\\//i.test(value));
		if (!value || !field.matches(${JSON.stringify(privateFields)})) return;
		const before = typing.get(field);
		const replaces = typed && before && value.slice(0, -1) === before;
		${reportPrivateValue}(value, replaces ? before : undefined);
		if (typed) typing.set(field, value);
		else typing.delete(field);
	};
	addEventListener("input", ({ target, data }) => {
		if (target instanceof HTMLInputElement) protect(target, data?.length === 1);
	}, true);
	addEventListener("change", ({ target }) => typing.delete(target), true);
	// Scripts, React included, set values without an event.
	const live = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
	Object.defineProperty(HTMLInputElement.prototype, "value", {
		...live,
		set(value) {
			const before = this.value;
			live.set.call(this, value);
			if (this.value !== before) protect(this, false);
		},
	});
	const highlight = new Highlight();
	CSS.highlights.set("private", highlight);
	new MutationObserver(() => {
		highlight.clear();
		const texts = document.createTreeWalker(document, NodeFilter.SHOW_TEXT);
		while (texts.nextNode()) {
			const node = texts.currentNode;
			if (!/@|erasure-status/i.test(node.data) || node.parentNode.matches?.("script, style")) continue;
			for (const match of node.data.matchAll(/[^\\s@]{1,64}@[^\\s@]{1,255}|\\S{0,200}\\/erasure-status\\/\\S+/gi))
				highlight.add(new StaticRange({
					startContainer: node,
					startOffset: match.index,
					endContainer: node,
					endOffset: match.index + match[0].length,
				}));
		}
	}).observe(document, { childList: true, subtree: true, characterData: true });
}`;
