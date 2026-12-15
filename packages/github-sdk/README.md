# GitHub SDK

Typed access to GitHub's REST and GraphQL APIs over HTTP. It exists so that consumers call a function per GitHub operation instead of assembling CLI arguments and parsing output, and so that the same code can talk to a simulated GitHub in tests. It reads a repository's issues, pull requests, checks, workflow runs, commits, Project and stacks, and writes only a pull request's base branch and stacks.

## Capabilities

- **Configured target**: The caller supplies the base URL, token, owner, repository and Project. Nothing about a particular repository is built in.
- **Complete objects**: A supported object is read with every scalar and enum field GitHub offers for it, under GitHub's own field names. `Repository.tempCloneToken` and a commit's `tarballUrl` and `zipballUrl` are the exceptions, because they carry credentials.
- **Complete lists**: A list is returned whole or the read fails as a whole. A list operation reads every page, each with a request of its own, up to a limit the caller may set. A list inside an object, such as an issue's labels, is reported as a plain array, and the read fails when GitHub holds more entries than it returned.
- **Many issues and pull requests in one request**: A read of several issues, several pull requests, or both together reports each number with what it found, or with nothing when the repository has no such issue or pull request, so one missing item does not hide the others.
- **Only chosen fields**: A read of many issues and pull requests can name the fields it needs. GitHub then demands token access for those fields only and sends less. Each item is reported by itself, so one that is missing, or holds a list longer than GitHub returns, does not fail the others. The same request can read the tip commits of named branches and of the default branch.
- **Access checks**: Whether the token reaches the repository's issues, its pull requests or the Project is checked with a query that names no field beyond what the answer needs. GitHub demands a token scope for every field a query names, so a complete read of an issue is refused to a token without Project scope even though that token can read issues.
- **Commit comparisons and branch refs**: A comparison of two branches or commits reports its status (ahead, behind, identical or diverged), merge base, commits and changed files under the REST API's field names. A consumer that needs only the status, the distance and the merge base reads the relation of two commits, which a large comparison never fails. A branch ref is read with every field of the commit it points at, including its parents, author, committer and signature.
- **Pull requests by head, base and state**: A list of pull requests can be limited to a head branch, a base branch and a set of states. It is read complete and oldest first, or with chosen fields only and newest first, which serves a consumer that needs the latest few.
- **Checks of a pull request**: A pull request is read with the status check rollup of its head commit: the rollup's state, the commit it belongs to, and every check run and status context with all their fields. One request asks, for any number of those checks, whether each is required of a given pull request.
- **Workflow runs and their jobs**: The workflow runs of the repository are listed newest first, and the jobs of a run's latest attempt are read with their steps, both under the REST API's field names and up to a limit the caller may set.
- **Project field values by name**: An issue read reports, for each Project item of the issue, the values of the Project fields the caller names. Naming the fields keeps the query within the cost and size GitHub allows for a batch of issues.
- **A Project and its items**: The configured Project is read with every scalar field GitHub offers for it, including whether the viewer can update it, its item count and the definitions of its fields with the options of each single-select field. Its items are listed page by page, optionally narrowed by a filter query in GitHub's Project filter syntax and by archived state, up to a limit the caller may set. Each item is reported with the issue, pull request or draft it stands for and with every field value it has. A page of a hundred items costs one point of the GraphQL quota, as a page without the field values does.
- **An index of a Project**: Which issues and pull requests a Project holds and when each last changed is read page by page, together with the repository's default branch, so a consumer can tell what changed with few requests.
- **Where a pull request was merged**: A single REST request reads whether and when a pull request was merged, its merge commit and head commit, and the base branch with its repository's full name and default branch.
- **A pull request's base branch**: The base branch of a pull request is changed in one request. The result is the pull request as GitHub's REST API describes it after the change, under the REST API's field names.
- **Stacks**: The stacks that hold a pull request are read with every field GitHub lists for a stack and for each pull request in it, from the bottom of the stack to its top. A stack is created from pull requests named from its bottom to its top, and pull requests are added on top of an existing stack in the order they are named. Both writes report the stack as GitHub answers them, which describes each pull request further: its title, author, URLs, and the branch, commit and repository of its head and its base.
- **Quota facts and token scopes with every outcome**: Each result, successful or failed, reports the resource, limit, remaining, used and reset time GitHub sent, plus retry-after and GraphQL query cost when present, and the scopes granted to the token. A fact GitHub did not send is `null`. A caller can also be told the facts of each answer as it arrives, so it can account for a call that sends several requests.
- **Validated responses**: Every response is decoded through a schema. A response that does not match is a failure, never a partial value.
- **Cancellation and timeouts**: Every call accepts an abort signal and a timeout. The timeout applies to each request of a call that makes several.
- **Classified failures as values**: A call resolves to a result whose `failure` names what went wrong, so a consumer never reads error text. It rejects only for a programming error such as an invalid timeout. The classes are:
  - `unavailable`: GitHub could not be reached or the connection broke.
  - `timeout` and `cancelled`: the call's timeout elapsed, or its caller aborted it.
  - `authentication`, `permission`, `not-found`, `validation-rejected` and `server-error`: GitHub refused the request. A `validation-rejected` failure lists the errors GitHub named with its refusal, each with its resource, field, code, message and value, so a consumer can tell why a write was rejected.
  - `primary-quota-exhausted` and `secondary-rate-limit`: GitHub rate limited the request. The result's quota facts say when to try again.
  - `graphql-errors`: a GraphQL response listed at least one error. The read fails as a whole, whatever data came with it, and the failure exposes each error's type, message and path.
  - `incomplete-read`: GitHub holds more of a list than it returned, or announced a further page it did not serve.
  - `malformed-response`: the response did not match its schema.

## Boundaries and constraints

- The SDK makes no pacing, queuing, retry or caching decisions. Each call sends exactly one HTTP request, except a list operation, which sends one for each page. The quota facts of such a call are those of its last answer, with the GraphQL query cost of all its requests added up.
- A further page of a REST list is requested from the configured base URL, whatever address GitHub announces it at, so the token is sent nowhere else.
- A single issue or pull request the repository does not have is a `graphql-errors` failure whose error has the type `NOT_FOUND`. Only a read of several items reports it per item.
- A comparison is read in one request. GitHub lists at most 250 of its commits and 300 of its changed files and does not say when it leaves files out, so a comparison with more commits than it lists, or with 300 files, is an `incomplete-read` failure.
- A branch the repository does not have is a `not-found` failure. When the branch ref read finds none, GitHub answered with status 200 and no error, so the failure's `status` is 200.
- Issues and pull requests share their numbers, but an issue is found only as an issue and a pull request only as a pull request.
- A pull request's `timelineItems` holds only the events that changed, deleted or force-pushed its base branch. A read of chosen fields can also ask for `latestBaseRefEvents`, the last hundred of them, which tells whether there are earlier ones instead of failing the read.
- A read of chosen fields describes a pull request's reviews and checks with fewer fields and a requested reviewer only when it is a user, because GitHub shows a team only to a token with organization access. A check's state is GitHub's own word there, so a state GitHub adds later does not fail the read. A missing item is a `not-found` failure of that item.
- A requested reviewer is read as a user, a bot, a mannequin or a team. Any other kind is reported by its kind alone.
- A pull request's `baseRefOid` is the base commit GitHub last compared it with, which can be older than the tip of `baseRef`.
- A pull request whose head commit has no check run and no commit status has no rollup. The rollup's `commit` says which commit the checks belong to, so a consumer can tell a rollup of an older head apart.
- A check or a pull request GitHub does not have is reported as a requirement of `null`, so one stale check id does not fail the read of the others.
- The lists of workflow runs and of a run's jobs are paged by number, so every request of one read asks for pages of one size: the limit, when that is less than a page. A list that ends short of the count GitHub reports is an `incomplete-read` failure.
- A workflow run is read without the repository objects, pull requests and referenced workflows GitHub repeats in it. The `status` and `conclusion` of a run, a job and a step are GitHub's own words, such as `completed` and `success`, and are not limited to a known set.
- The blocked-by list of the REST endpoint holds issues under the REST API's field names, with their scalar fields, author, labels and assignees, in the order the dependencies were added. The `blockedBy` field of an issue lists the newest dependency first.
- A Project is found under a user or an organization. A Project number the owner does not have is a `graphql-errors` failure whose error has the type `NOT_FOUND`. An owner GitHub does not have is a `not-found` failure with the status 200, because GitHub answered without an error.
- A Project's `items.totalCount` and a list of its items leave out archived items unless the list asks for them. The list reports the `id` of the Project it read, and pages that belong to different Projects are an `incomplete-read` failure.
- GitHub evaluates the filter query. It was measured to compare `updated:` with the day the item itself last changed, such as a field value, and not with the day its issue or pull request did, and to list an item only some time after it was added.
- An item's `content` is `null` when the viewer may not see it. The content of an issue or a pull request is a reference: its id, number, state, title, URL, last update and repository.
- A field value that holds a date, an iteration, a number, a single-select option or text is read with all its fields. A value of any other kind, such as the labels, assignees or repository GitHub lists among an item's values, is reported by its kind and the field it belongs to, without contents. Its `field` is `null` for a kind GitHub introduced after those.
- A write is sent once. The SDK checks only that the numbers it is given are positive integers and that a base has a name; whether pull requests can be stacked, and how many a stack needs, is GitHub's to reject.
- A REST pull request is read without the repository objects of its head and base, its milestone, its requested teams, its automatic merge and its links. GitHub answers a change of base before it has worked out again whether the pull request merges, so `mergeable` and `rebaseable` are usually `null` in that answer.
- GitHub was measured to refuse a change of base while a stack holds the pull request, even a change to the base it has.
- A pull request is in no stack, in one, or in several: GitHub was measured to create several stacks of the same pull requests when they are created at the same moment. So the read reports a list, newest stack first, which is empty for a pull request no stack holds and for one GitHub does not have.
- GitHub's list of stacks holds each pull request with its number, state, draft state, merge time and head only. A pull request stays in its stack when it is closed.
- GitHub was measured to answer an addition to a stack that another request is changing with the status 409, which is a `validation-rejected` failure without listed errors.
- It depends on no Factory package. Sync, storage, pacing and availability belong to its consumers.
- Local Git operations against the GitHub remote are outside this package.
- GitHub marks a secondary rate limit only in its message, so the SDK reads that wording, or a `retry-after` header, on a 403 or 429. Without either sign, no quota left means the primary quota is exhausted, a 429 is a secondary rate limit and a 403 is a permission failure.
- A GraphQL error of type `RATE_LIMITED` is a rate-limit failure, not `graphql-errors`.
- Every other 4xx status is `validation-rejected`.
- Tests that need a simulated GitHub live in the [GitHub tester](../github-tester/README.md), which depends on this package. The tests here feed the SDK responses shaped like GitHub's own.
- The schemas are checked against answers captured from the real GitHub. Those captures and their tests also live in the tester, under [fidelity](../github-tester/README.md#fidelity-to-the-real-github).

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
