---
name: github-markdown-bodies
description: Preserve multiline Markdown in GitHub bodies. Use before creating or editing PRs, issues, reviews, or comments with gh.
---

Supply Markdown as structured data. For `gh`, write the body to a temporary file with a file-writing tool and pass its path as a literal `--body-file` argument. For an API request use a structured argument or JSON encoder with `gh api --input`. Keep external text out of executable shell commands, generated source and heredocs.

Read the published body back, compare it with the intended Markdown, then remove the temporary file.
