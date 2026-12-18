# GitHub operations

Use `gh api graphql`. A GraphQL response can contain `errors` even when the request succeeds, so check them.

- **List threads:** the PR's `reviewThreads` connection gives each thread's `id`, `isResolved`, `isOutdated`, and `comments`. Paginate both the threads and each thread's comments.
- **Reply:** `addPullRequestReviewThreadReply` with the thread `id` as `pullRequestReviewThreadId`. Pass the body from a file.
- **React:** `addReaction` with the original comment's node `id` as `subjectId`, and `THUMBS_UP` or `THUMBS_DOWN` as `content`. Node IDs are not the numeric REST IDs.
- **Resolve:** `resolveReviewThread` with the thread `id`. Check that the result shows `isResolved: true`.

If a mutation fails or its response is lost, re-read the thread before retrying, so you don't reply or react twice.
