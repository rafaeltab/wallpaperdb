# GitHub tester

A simulated GitHub for tests. It holds one in-memory model of a repository and lets a test read as a story about that repository, while the code under test talks to it through the [GitHub SDK](../github-sdk/README.md) or over HTTP.

## Capabilities

- **Scenario DSL**: A test describes issues, pull requests, reviews, branches and commits, checks and workflow runs, stacks, the Project and its field values, the token's scopes and each resource's quota, before or during a scenario.
- **Two protocol drivers over one model**: The HTTP driver is a fake server that answers as GitHub's REST and GraphQL API and is reached through the real SDK. The SDK driver implements the SDK's interface directly from the model, with no transport.
- **Driver parity**: The parity harness runs one scenario through every driver and fails unless they observe the same outcome.
- **GitHub's behaviour**: Quota is charged as GitHub charges it, lists are served page by page, writes change the model or are rejected as GitHub rejects them, and pull requests, checks and the Project follow their branches and commits as on GitHub.
- **Scripted failures**: A test makes GitHub unavailable, leaves a request unanswered, rate limits it, refuses it with an error status, or answers with GraphQL errors, an incomplete page or a changed state. Both drivers report each failure identically.
- **Controlled time and recorded requests**: The tester's clock moves only when the test advances it, and the tester lists the requests it received with their quota cost and the failure each met.
- **Unsupported use fails loudly**: A request the tester cannot simulate is answered with an error that names it, and stopping the tester then fails the test even if the code under test swallowed that error.

## Technology and boundaries

- The GraphQL side executes requests with [graphql-js](https://graphql.org/graphql-js/) against the part of GitHub's schema the model can answer, and only for queries the SDK sends.
- Timeouts run on the real clock in both drivers, because the SDK's do. The tester's clock controls GitHub's time only.
- It depends on the SDK and on no Factory package. Tests that need both packages live here, because the SDK cannot depend on its own tester.

## Measured GitHub behaviour

- A query that reads issues or pull requests costs what GitHub was measured to charge for the number it asks for.
- A rejected write answers with the status, message and listed errors GitHub was measured to answer.
- A rollup is a failure when a check failed and otherwise pending while a check has not finished. GitHub was measured to follow that rule for commit statuses; for check runs it is assumed.
- A stack is listed as open while one of its pull requests is. GitHub was measured with one pull request closed, and the rest is assumed.
- A scripted 403 on a resource with no quota left reads as an exhausted primary quota, as it does from GitHub.

## Fidelity to the real GitHub

[`captures/`](captures) holds, for every SDK operation, the requests the SDK sent to the real GitHub and the answers GitHub gave. The [recorded-response tests](test/capture/recorded-responses.test.ts) fail when the SDK builds a captured request differently, misreads a captured answer, or when the fake server answers with another status, header format or shape than GitHub did. No test calls GitHub.

The captures are taken from the private repository `zero-two-rafaeltab/wallpaperdb-github-sdk-captures` and its private Project number 2. Whatever a captured operation reads must be created there and left in place. One account owns everything in it, so no capture holds a review request, an approving review, a check run, a required check or a workflow run; the SDK's own tests cover those with responses written by hand.

A capture is committed to a public history, so [the scrubbing](src/capture/scrub.ts) removes the token, cookies, email addresses and IPv4 addresses, and the capture stores nothing when a credential-shaped value is left.

### Running the capture

Run the capture by hand when an operation is added or when GitHub changes. It needs a token that can read the capture repository and Project, which takes the `project` scope, and write its pull requests:

```sh
make build PACKAGE=github-tester
GITHUB_CAPTURE_TOKEN="$(gh auth token)" \
  GITHUB_CAPTURE_REPOSITORY=zero-two-rafaeltab/wallpaperdb-github-sdk-captures \
  make run PACKAGE=github-tester SCRIPT=capture
```

[The preparation](src/capture/preparation.ts) undoes what an earlier run wrote, so the capture can run again at any time. Commit the changed files.

### Adding an operation

1. Add the call to [the capture's table](src/capture/operations.ts).
2. Create whatever the call reads in the capture repository. For a call that writes, make [the preparation](src/capture/preparation.ts) undo the write. When the repository cannot hold it, name the failure GitHub answers with in `capturedFailures`.
3. Run the capture and commit the new file.
4. In the [recorded-response tests](test/capture/recorded-responses.test.ts), add the value the SDK must report for the captured answer, and make the simulated repository hold what the capture repository holds.
5. When the operation depends on a response header that is not stored yet, add it to [the scrubbing](src/capture/scrub.ts) and run the capture again.
