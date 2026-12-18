# Maintaining the coding guidelines

Scope: changes to the coding guidelines themselves.

- New and changed code follows the guidelines. Existing code that doesn't is not a precedent to copy. Examples and historical plans don't add standards.
- Give each rule one home. Link to it from elsewhere instead of copying it.
- State each document's scope. Backend rules don't apply to frontend code unless a rule says so.
- Testing guidance belongs in $testing, not in the coding standards.
- Put mechanically checkable syntax, such as formatting, import order, and type strictness, in tool configuration. Semantic design constraints stay in the guidelines even when a tool enforces them; name the enforcing rule beside them. When a check or its scope changes, update the [tool-enforced boundary](../../.agents/skills/delivery/review-loop/references/tool-enforced-boundary.md).
- When reorganizing, keep each rule's meaning. Call out any change of meaning explicitly.
