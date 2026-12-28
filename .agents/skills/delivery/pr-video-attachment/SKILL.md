---
name: pr-video-attachment
description: Attach a browser recording as a playable video in a GitHub pull request description when creating or updating a PR.
---

# PR video attachment

For a PR-only demonstration, keep the recording outside Git. Use a GitHub CLI version whose `gh pr create` or `gh pr edit` help lists `--attach`; update the CLI or use GitHub's attachment UI if the flag is absent.

Put the video reference alone in its paragraph in the PR body file:

```markdown
![](/absolute/path/demo.webm)
```

Pass that same path with `--attach` and the body file with `--body-file` to `gh pr create` or `gh pr edit`. GitHub replaces the local reference with an uploaded attachment that renders as a video player.

After publishing:

1. Check that the PR renders a video player. This prints `player found`, or exits non-zero if there is no `<video>` tag with `controls`:

   ```bash
   gh api repos/OWNER/REPO/issues/NUMBER -H 'Accept: application/vnd.github.full+json' \
     --jq '.body_html | if test("<video\\s[^>]*\\scontrols[\\s=>]") then "player found" else error("no video player") end'
   ```

2. Copy the `https://github.com/user-attachments/assets/…` URL from the PR's Markdown body. Check that reviewers can open it:

   ```bash
   curl -fsSL -r 0-0 -o /dev/null -w '%{http_code} %{content_type}\n' URL
   ```

   Expect `206` or `200` with a `video/*` type.

   - Don't use `curl -I` or another `HEAD` request. It returns `403` for a working attachment.
   - Don't use the signed URL from `<video src>`. It contains a token that gives anyone access for 5 minutes, so it proves nothing about the attachment. After that it fails.

Fix a missing or inaccessible attachment before finishing.
