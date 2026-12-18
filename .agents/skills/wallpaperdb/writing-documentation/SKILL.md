---
name: writing-documentation
description: Rules for writing and editing documentation. Use before changing any Markdown doc, README, glossary, ADR, skill, or AGENTS.md.
---

# Writing documentation

## Decide whether to write

Most changes need no documentation. Write or edit docs only when:

1. The task asks for it.
2. Your change makes an existing line wrong. Fix or delete that line.

Don't describe how the code works. The code is the source. Document only what a reader can't learn from the code, config, or `make help`: the reason behind a decision, a constraint from outside the repository, or a step only a human can do.

## Write

1. Use plain words and short sentences. One idea per sentence.
2. Write steps as a numbered list, in the order they happen.
3. Say what to do. Leave out edge cases the reader would handle anyway.
4. Use the terms the code and glossary use.
5. Link to the source instead of copying it.
6. Know how readers reach this document and what they have already read on the way. Don't repeat or re-link it. For example, every agent reads `AGENTS.md` and a skill's description, so don't restate or link what they already cover.
7. Delete no-ops: sentences that don't change what the reader does. Listing the caller's inputs is a common one, and it makes optional inputs look required.

## Skills and AGENTS.md

1. Refer to skills as `$<skillname>`, not Markdown links. The [Markdown link checker](../../../../scripts/check-markdown-links.ts) rejects links to a skill and links to missing files.
2. Put in `AGENTS.md` only what at least 90% of agents working in its scope need. Put specialized guidance in a skill or a linked document with a clear reading trigger.
3. These rules cover our own skills and our edits to upstream skills. Leave untouched upstream content as it is.

## Edit

1. To fix a step, rewrite it. Don't append a clause or an exception.
2. Delete lines that are wrong, stale, or repeated elsewhere.
3. Re-read the whole section after editing. It should be no longer than before, unless the task asked for more.

## Check

Read the result as someone new to the task. Rewrite any sentence that needs a second read.
