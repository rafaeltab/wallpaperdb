## Change publication

All rules here only apply to WallpaperDB. Unless the user specified otherwise you're allowed to:

- Push changes to the task's working branch
- Force push with lease to the task's working branch
- Create draft or ready PR
- Mark a draft PR as ready for review

Use the $pr skill for creating PRs.

## Pull request history

- PRs merge by rebase.
- Fix review findings with new commits.
- Resolve conflicts with the base by rebasing, never by merging the base into the PR.
- If only the base moved, existing reviews and CI still count.
