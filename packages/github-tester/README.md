# GitHub tester

A simulated GitHub for tests. It holds one in-memory model of a repository and lets a test read as a story about that repository, while the code under test talks to it through the [GitHub SDK](../github-sdk/README.md) or over HTTP.

## Capabilities

- **Scenario DSL**: A test changes the simulated repository, the token's scopes and each resource's quota, before or during a scenario.
- **Two protocol drivers over one model**: The HTTP driver is a fake server that answers as GitHub's REST and GraphQL API and is reached through the real SDK. The SDK driver implements the SDK's interface directly from the model, with no transport. A scenario selects a driver when it starts the tester and is otherwise unchanged.
- **Driver parity**: The parity harness runs one scenario through every driver against a fresh model and fails unless they observe the same outcome.
- **Realistic quota**: Each answered request is charged to its resource, so quota goes down as requests are made and returns at the reset time. A request to a resource with no quota left is refused as GitHub refuses it.
- **Scripted failures**: A test makes the simulated GitHub unavailable, leaves a request unanswered so that it times out, or has it answer with a secondary rate limit with or without a retry-after, with 401, 403, 404, 422 or a 5xx status, or with GraphQL errors beside the data. A script fails the next request, a number of requests or every request until it is cleared, and can be limited to one operation. Both drivers report each failure identically.
- **Controlled time**: The tester's clock starts at a fixed instant and moves only when the test advances it.
- **Recorded requests**: The tester lists the requests it received with their quota cost and the failure each met, in the same form for both drivers. The HTTP driver also lists the raw HTTP requests it received.

## Boundaries and constraints

- Unsupported use fails loudly. An endpoint, GraphQL request or quota state the tester cannot simulate is answered with an error that names it, and stopping the tester then fails the test even if the code under test swallowed that error.
- The GraphQL side executes requests against the part of GitHub's schema the model can answer, and only for queries the SDK sends.
- A rate limit is scripted as a secondary rate limit or by spending a resource's quota; GraphQL errors that report one are unsupported. A scripted 403 on a resource with no quota left reads as an exhausted primary quota, as it does from GitHub.
- A scripted failure costs no quota, except GraphQL errors, whose query still ran. Answers from GitHub's API (403, 404, 422 and rate limits) carry quota facts and token scopes; 401, 5xx, an unavailable GitHub and an unanswered request carry none.
- Timeouts run on the real clock in both drivers, because the SDK's do. The tester's clock controls GitHub's time only.
- It depends on the SDK and on no Factory package.
- Tests that need both packages live here, because the SDK cannot depend on its own tester.
