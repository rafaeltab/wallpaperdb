# GitHub SDK

Typed access to GitHub's REST and GraphQL APIs over HTTP. It exists so that consumers call a function per GitHub operation instead of assembling CLI arguments and parsing output, and so that the same code can talk to a simulated GitHub in tests.

## Capabilities

- **Configured target**: The caller supplies the base URL, token, owner, repository and Project. Nothing about a particular repository is built in.
- **Complete objects**: A supported object is read with every scalar and enum field GitHub offers for it, under GitHub's own field names. `Repository.tempCloneToken` is the exception, because it is a credential.
- **Quota facts and token scopes with every outcome**: Each result, successful or failed, reports the resource, limit, remaining, used and reset time GitHub sent, plus retry-after and GraphQL query cost when present, and the scopes granted to the token. A fact GitHub did not send is `null`.
- **Validated responses**: Every response is decoded through a schema. A response that does not match is a failure, never a partial value.
- **Cancellation and timeouts**: Every call accepts an abort signal and a timeout.
- **Failures as values**: A call resolves to a result whose `failure` names what went wrong. It rejects only for a programming error such as an invalid timeout.

## Boundaries and constraints

- The SDK makes no pacing, queuing, retry or caching decisions. Each call sends exactly one HTTP request.
- It depends on no Factory package. Sync, storage, pacing and availability belong to its consumers.
- Local Git operations against the GitHub remote are outside this package.
- Failures other than cancellation, timeout and a malformed response are reported as `unclassified` until [failure classification](https://github.com/rafaeltab/wallpaperdb/issues/1186) lands.
- Tests that need a simulated GitHub live in the [GitHub tester](../github-tester/README.md), which depends on this package. The tests here feed the SDK responses shaped like GitHub's own.

## Supported surfaces

A checked surface is implemented. The unchecked surfaces in the first list are planned by the [GitHub SDK specification](https://github.com/rafaeltab/wallpaperdb/issues/1183).

- [x] **Rate limit**: read the current quota per resource.
- [x] **Repository**: read the repository, including visibility, the viewer's permissions and the default branch with its tip.
- [ ] **Issues**: read one, read many in one request, and list, including labels, assignees, author, parent issue, comment count, Project items with their field values, blocked-by dependencies, closing pull requests and cross-reference timeline events.
- [ ] **Issue dependencies**: read an issue's blocked-by list through the REST endpoint.
- [ ] **Pull requests**: read one, read many in one request, and list filtered by head, base and state, including draft state, mergeability, head and base refs and commits, merge state and merge commit, labels, review decision, reviews, requested reviewers, closing issue references and base-ref timeline events.
- [ ] **Pull request update**: change a pull request's base branch.
- [ ] **Checks**: read the status check rollup of a commit with its check runs and status contexts, and whether each is required for a given pull request.
- [ ] **Actions**: list workflow runs, and read a run's jobs with their steps.
- [ ] **Commits and refs**: compare two commits, and read a branch ref.
- [ ] **Projects v2**: read a Project and its items with pagination and a filter query, including the viewer's ability to update it.
- [ ] **Stacks**: read the stack a pull request belongs to, create a stack, and add a pull request to a stack.

Not supported and not planned:

- [ ] Writing issues, labels, assignees, comments, reviews or Project fields.
- [ ] Creating pull requests.
- [ ] Workflow logs and reruns.
- [ ] Search.
- [ ] Branch creation.
