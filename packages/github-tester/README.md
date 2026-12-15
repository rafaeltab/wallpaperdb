# GitHub tester

A simulated GitHub for tests. It holds one in-memory model of a repository and lets a test read as a story about that repository, while the code under test talks to it through the [GitHub SDK](../github-sdk/README.md) or over HTTP.

## Capabilities

- **Scenario DSL**: A test changes the simulated repository, the token's scopes and each resource's quota, before or during a scenario. It creates issues and changes their state, body, labels, assignees, parent and blocked-by dependencies. It pushes commits to branches, force-moves branches and deletes them. It opens pull requests, changes their base, head and draft state, reviews them and requests reviews, closes and merges them, and links them to the issues they close or mention. It stacks pull requests, adds pull requests to a stack and dissolves a stack. It starts check runs on commits and completes them with any conclusion, sets commit statuses, marks a check as required on a branch, and runs workflows with jobs and moves their steps on. It adds issues and pull requests to the Project, chooses options of single-select fields such as Status, Priority and Size for them, and archives and restores items. It describes the labels and users both refer to.
- **Two protocol drivers over one model**: The HTTP driver is a fake server that answers as GitHub's REST and GraphQL API and is reached through the real SDK. The SDK driver implements the SDK's interface directly from the model, with no transport. A scenario selects a driver when it starts the tester and is otherwise unchanged.
- **Driver parity**: The parity harness runs one scenario through every driver against a fresh model and fails unless they observe the same outcome.
- **Realistic quota**: Each answered request is charged to its resource, so quota goes down as requests are made and returns at the reset time. A query that reads issues or pull requests costs what GitHub was measured to charge for the number it asks for. A request to a resource with no quota left is refused as GitHub refuses it.
- **Lists as GitHub serves them**: A list longer than a page is served page by page, with GraphQL cursors or the REST `link` header. An issue or a pull request with a list longer than GitHub serves in one answer, such as its labels or reviews, fails a GraphQL read as incomplete, through both drivers.
- **Pull requests that behave as GitHub's do**: Issues and pull requests take their numbers from one sequence, in which a scenario can name a number of its own. A pull request follows its head branch while it is open, records each change, force push and deletion of its base branch, and reaches its review decision from its reviews. Merging adds a merge commit to the base branch, under an id the scenario can choose, and, on the default branch, closes the issues the pull request closes. An issue shows the pull requests that close it and a cross-reference from each pull request that refers to it.
- **Writes that change the model**: A change of a pull request's base and a write of a stack reach the model through either driver, so later reads show the new base, the event that records the change, and the stack. A write GitHub would not accept is rejected with the status, message and listed errors GitHub was measured to answer, and changes nothing: a base that does not exist or holds nothing new, a closed pull request, a pull request a stack holds, too few pull requests, pull requests that are missing, closed, already stacked or not based on one another.
- **One Project**: The simulated Project starts with the fields GitHub gives a new Project and gains a single-select field or an option when a scenario first names it. An item lists the values GitHub lists for it: its title, its repository, its assignees, labels and linked pull requests when it has any, and the options chosen for it. An issue shows its Project item with the same values.
- **Checks that belong to commits**: A commit starts without checks, so a new commit on a pull request's head has no rollup until the test adds a check to it. The rollup's state follows from its check runs and statuses. A check is required of a pull request when the test marked its name as required on the pull request's base branch. Each job of a workflow run is a check run of the run's commit: completing the check completes the job, and the run is as far along as its jobs.
- **Scripted failures**: A test makes the simulated GitHub unavailable, leaves a request unanswered so that it times out, or has it answer with a secondary rate limit with or without a retry-after, with 401, 403, 404, 410, 422 or a 5xx status, or with GraphQL errors beside the data. It can also answer a page of a list with a claim of more results than can be fetched, and reject a write the way GitHub does when what it writes to changed after the caller read it. A script fails the next request, a number of requests or every request until it is cleared, and can be limited to one operation. Both drivers report each failure identically.
- **Controlled time**: The tester's clock starts at a fixed instant and moves only when the test advances it.
- **Checked against the real GitHub**: Stored captures of the real GitHub's answers are the reference for the fake server and for the SDK's schemas. See [fidelity](#fidelity-to-the-real-github).
- **Recorded requests**: The tester lists the requests it received with their quota cost and the failure each met, in the same form for both drivers. The HTTP driver also lists the raw HTTP requests it received.
- **Changes between request and answer**: A test can run its own code after the HTTP driver received a request and before the request is answered, to hold the answer or change the model first.

## Boundaries and constraints

- Unsupported use fails loudly. An endpoint, GraphQL request or quota state the tester cannot simulate is answered with an error that names it, and stopping the tester then fails the test even if the code under test swallowed that error.
- The GraphQL side executes requests against the part of GitHub's schema the model can answer, and only for queries the SDK sends.
- The Project filter query is evaluated for `is:issue`, `is:pr` and `updated:` with `>=`, `>`, `<=` or `<` and a date, separated by spaces, all of which an item has to match. Any other query is unsupported. `updated:` compares the day the item itself last changed, as GitHub was measured to.
- A Project holds issues and pull requests of the simulated repository, each at most once, in the order they were added. Draft issues are not simulated, an item is never removed or restored from the archive, and only single-select fields take a value. An item lists no value for a pull request's reviewers.
- A page that claims more results is scripted for the lists read page by page with GraphQL cursors: issues, pull requests, chosen fields of pull requests, Project items and the Project index. The page is answered as having a further page without a cursor to it. For any other operation the script is unsupported.
- Commits form a history with parents, so comparisons report what GitHub reports for it. A commit adds files of one line each; files are never changed or removed. A merge commit and the repository's first commit are made and signed by GitHub, and every other commit is unsigned.
- A branch a pull request names is created with a commit of its own on the default branch when the repository has none by that name. A commit id the repository does not have becomes a new commit on top of the branch when it is set as a pull request's head or a default branch's tip, and a rewrite of the branch's tip with the same parents when a branch is force-moved to it.
- Moving a branch records a force push on the pull requests based on it only when the move leaves commits behind. A comparison names branches and full commit ids, not tags or abbreviated ids.
- A rollup lists its checks in the order they were first added, where GitHub orders them by state and name. Its state is a failure when a check failed and otherwise pending while a check has not finished. GitHub was measured to follow that rule for commit statuses; for check runs it is assumed.
- A check run that is started again and a status that is set again get a new id, as on GitHub, and keep their place in the rollup.
- A workflow run has one attempt, and its jobs keep the steps the test described when it created the run. Asking for the jobs of every attempt is unsupported.
- Only a user reviews or is asked to review. A cross-reference comes from a pull request, not from another issue.
- The REST side serves an issue object with every field GitHub answers. The fields the model does not hold, such as reactions and the milestone, are empty.
- A stack takes its number from the sequence issues and pull requests share, as on GitHub. A scenario can give it another number of that sequence, as it can an issue. The DSL stacks pull requests whatever they are based on and whether or not a stack holds them already, so a scenario can describe a pull request in several stacks, which GitHub was measured to produce only when stacks are created at the same moment. A stack is listed as open while one of its pull requests is: GitHub was measured with one pull request closed, and the rest is assumed. So is the wording of a rejection that names several closed pull requests. What GitHub does to a stack when one of its pull requests is merged is not simulated.
- A scripted state change rejects each write in one way: a change of base as that of a pull request closed in the meantime, a new stack as pull requests that no longer follow one another, and an addition as a stack another request is changing, with the status 409. The script waits for a write, and scripting it for an operation that writes nothing is unsupported.
- The fake server updates nothing of a pull request but its base, lists stacks only by a pull request they hold, and does not dissolve a stack, because the SDK asks for none of those.
- A rate limit is scripted as a secondary rate limit or by spending a resource's quota; GraphQL errors that report one are unsupported. A scripted 403 on a resource with no quota left reads as an exhausted primary quota, as it does from GitHub.
- A scripted failure costs no quota, except GraphQL errors, whose query still ran. Answers from GitHub's API (403, 404, 410, 422 and rate limits) carry quota facts and token scopes; 401, 5xx, an unavailable GitHub and an unanswered request carry none.
- Timeouts run on the real clock in both drivers, because the SDK's do. The tester's clock controls GitHub's time only.
- It depends on the SDK and on no Factory package.
- Tests that need both packages live here, because the SDK cannot depend on its own tester.

## Fidelity to the real GitHub

[`captures/`](captures) holds, for every SDK operation, the requests the SDK sent to the real GitHub and the answers GitHub gave. The [recorded-response tests](test/recorded-responses.test.ts) read those files and fail when:

- the SDK no longer builds a captured request the same way,
- the SDK drops or misreads a field or quota fact GitHub answered, or
- the fake server answers with another status, another header format or another shape than GitHub did. Shape means the fields, their types, whether a field is null, whether a list is empty and how a time is written. Values are free to differ, and so is the address at which a `link` header announces a page.

No test calls GitHub. The tests read only the stored captures, and a test that tries to reach anything beyond the loopback interface fails.

### The capture repository

The captures are taken from the private repository `zero-two-rafaeltab/wallpaperdb-github-sdk-captures` and from the private Project `wallpaperdb-github-sdk-captures`, number 2 of the same account. Both exist only for the capture, so whatever a captured operation reads must be created there and left in place. The capture refuses a repository or a Project that is not private.

The Project holds four issues and one pull request of the repository as items, one of them archived, with options chosen for its Status, Priority and Size fields. The capture finds it by the number in [the capture's table](src/capture/operations.ts).

One account owns the repository and everything in it. GitHub lets nobody approve their own pull request or ask themselves for a review, so no capture holds a review request or an approving review. The SDK's own tests cover those with responses written by hand.

GitHub Actions starts no workflow run in the repository, although its `capture/checks` branch holds a workflow, and GitHub offers neither branch protection nor rulesets for a private repository of this account. So no capture holds a check run, a required check, a workflow run or a job. The checks the captures hold are commit statuses, none of them required. The list of workflow runs is captured empty, and the jobs of a run are captured as GitHub's answer for a run it does not have. The SDK's own tests cover the rest with responses written by hand, and the tester's answers for them are checked only against the SDK's schemas.

### What the capture writes

Three captured calls change the capture repository. One changes the base of pull request #14 from `capture/base-a` to `capture/base-b`, one stacks pull requests #11 and #12, and one adds pull request #13 to that stack. Those four pull requests were opened for this, and the capture writes to nothing else: it refuses a repository in which one of them is missing, closed or opened from another branch.

A run leaves the stack and the changed base behind, and the next run undoes both before it captures anything. [The preparation](src/capture/preparation.ts) dissolves every stack that holds one of the three pull requests and puts pull request #14 back on `capture/base-a`. So the capture can be run again at any time, also after a run that stopped halfway, and nothing is reset by hand. A pull request is in one stack at most there, so the capture holds the list of stacks as a single page, and how GitHub continues that list was measured by hand: the tester's own tests hold it. Dissolving a stack is not an SDK operation, so the preparation asks GitHub for it directly. GitHub numbers a stack from the sequence of issues and pull requests, so every run uses up one number of the repository.

### Running the capture

The capture is run by hand, when an operation is added or when GitHub changes. It needs only a token that can read the capture repository and the capture Project, which takes the `project` scope, and write the repository's pull requests, and that repository's name:

```sh
make build PACKAGE=github-tester
GITHUB_CAPTURE_TOKEN="$(gh auth token)" \
  GITHUB_CAPTURE_REPOSITORY=zero-two-rafaeltab/wallpaperdb-github-sdk-captures \
  make run PACKAGE=github-tester SCRIPT=capture
```

It makes every call in [the capture's table](src/capture/operations.ts) through the real SDK, in the order of the table, and replaces the files in `captures/`. It stores nothing unless every call succeeds, or fails in the way the table says its capture is of. Commit the changed files.

### What a stored capture holds

A capture is committed to a public history, so [the scrubbing](src/capture/scrub.ts) decides what is stored:

- **Kept as GitHub sent it**: the names, ids, URLs, commit SHAs and times of the capture repository and of the account that owns it, the token's scopes, and the quota numbers.
- **Removed**: the token wherever it appears in a header, a path or a body value, cookies, and every value the scrubbing recognises as an email address or an IPv4 address. Each is replaced by a placeholder or left out. The patterns are narrow: an IPv6 address is not recognised, and an email address is recognised only as far as it is written with ASCII letters, digits and `.`, `_`, `%`, `+` or `-`. The `git@github.com` of an SSH remote is kept, because it identifies nobody.
- **Left out**: request headers the HTTP client adds by itself, and every response header that is not part of GitHub's API contract. Request ids are among the headers left out.

The capture stores nothing when a credential-shaped value is left after scrubbing, and [a test](test/stored-captures.test.ts) checks the stored files for the same.

### Adding an operation

1. Add the call to [the capture's table](src/capture/operations.ts). The package does not compile while an SDK operation is missing from it.
2. Create whatever the call reads in the capture repository. For a call that writes, open what it writes to for that purpose and make [the preparation](src/capture/preparation.ts) undo the write, so that the capture can run again. When the repository cannot hold it, name the failure GitHub answers the call with in `capturedFailures` of the same file, so that the capture is of that failure.
3. Run the capture and commit the new file.
4. In the [recorded-response tests](test/recorded-responses.test.ts), add the value the SDK must report for the captured answer to `reportedValues`, or the failure when the capture is of one, and extend `resemble` so the simulated repository holds what the capture repository holds. When the call finds what an earlier captured write left, name that in `writtenBefore`. The tests name every difference that is left.
5. When the operation depends on a response header that is not stored yet, add it to the list in [the scrubbing](src/capture/scrub.ts) and run the capture again.
