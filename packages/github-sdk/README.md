# GitHub SDK

Typed access to GitHub's REST and GraphQL APIs over HTTP. Consumers call a function per GitHub operation instead of assembling CLI arguments and parsing output, and the same code can talk to the simulated GitHub of the [GitHub tester](../github-tester/README.md).

## Capabilities

- **Configured target**: The caller supplies the base URL, token, owner, repository and Project. Nothing about a particular repository is built in.
- **Complete reads**: An object is read with every scalar and enum field GitHub offers, under GitHub's own field names, except fields that carry credentials. A list is read whole, page by page, or the read fails as a whole.
- **Cheap reads**: Many issues and pull requests are read in one request, optionally with only the fields the caller names, so GitHub demands token access for those fields only. Access checks and the Project index read only what their answer needs.
- **Quota facts with every outcome**: Each result, successful or failed, reports the quota and token scopes GitHub sent with it. A caller can also be told the facts of each answer of a call that sends several requests.
- **Classified failures as values**: A call resolves to a result whose `failure` names what went wrong: unavailable, timeout, cancelled, authentication, permission, not found, validation rejected, server error, exhausted quota, secondary rate limit, GraphQL errors, incomplete read or malformed response. A consumer never reads error text.
- **Cancellation and timeouts**: Every call accepts an abort signal and a timeout that covers the whole call.

## Technology and boundaries

- Every response is decoded through a [Zod](https://zod.dev) schema. A response that does not match is a failure, never a partial value. The schemas are checked against answers captured from the real GitHub, in the [GitHub tester](../github-tester/README.md#fidelity-to-the-real-github).
- The SDK makes no pacing, queuing, retry or caching decisions. Each call sends one request, or one per page of a list. Sync, storage, pacing and availability belong to its consumers.
- A further page of a REST list is requested from the configured base URL, whatever address GitHub announces it at, so the token is sent nowhere else.
- It depends on no Factory package. Local Git operations are outside it.

## Measured GitHub behaviour

- GitHub marks a secondary rate limit only in the wording of its message or with a `retry-after` header, so the SDK reads that wording.
- A page of a hundred Project items with their field values costs one point of the GraphQL quota.
- The Project filter query compares `updated:` with the day the item itself last changed, such as a field value, and not with the day its issue or pull request did. It lists an item only some time after it was added.
- GitHub refuses a change of base while a stack holds the pull request, even a change to the base it has.
- GitHub creates several stacks of the same pull requests when they are created at the same moment, so the stacks of a pull request are read as a list.
- GitHub answers an addition to a stack that another request is changing with the status 409.

## Supported surfaces

A checked surface is implemented. The unchecked surfaces in the first list are planned by the [GitHub SDK specification](https://github.com/rafaeltab/wallpaperdb/issues/1183).

- [x] **Rate limit**: read the current quota per resource.
- [x] **Repository**: read the repository, including visibility, the viewer's permissions and the default branch with its tip.
- [x] **Issues**: read one, read many in one request, also with chosen fields only, and list, including labels, assignees, author, parent issue, comment count, Project items with their field values, blocked-by dependencies, closing pull requests and cross-reference timeline events.
- [x] **Issue dependencies**: read an issue's blocked-by list through the REST endpoint.
- [x] **Pull requests**: read one, read many in one request, alone or together with issues and also with chosen fields only, and list filtered by head, base and state, oldest first or, with chosen fields only, newest first, and read where one was merged, including draft state, mergeability, head and base refs and commits, merge state and merge commit, labels, review decision, reviews, requested reviewers, closing issue references and base-ref timeline events.
- [x] **Pull request update**: change a pull request's base branch.
- [x] **Checks**: read the status check rollup of a pull request's head commit with its check runs and status contexts, and whether each is required for a given pull request, for many checks in one request.
- [x] **Actions**: list workflow runs, and read a run's latest jobs with their steps.
- [x] **Commits and refs**: compare two commits, read only how they relate, and read a branch ref.
- [x] **Projects v2**: read a Project and its items with pagination and a filter query, including the viewer's ability to update it, and index its items with the default branch.
- [x] **Stacks**: read the stacks a pull request belongs to, create a stack, and add pull requests to a stack.

Not supported and not planned:

- [ ] Writing issues, labels, assignees, comments, reviews or Project fields.
- [ ] Removing a pull request from a stack, and dissolving a stack.
- [ ] Creating pull requests.
- [ ] Workflow logs and reruns.
- [ ] Search.
- [ ] Branch creation.
