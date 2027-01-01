# Coding standards

Judgment calls that automated checks can't enforce.

## Security and boundaries

- Authorize every protected operation in domain or application policy; never trust a caller-supplied owner.
- Bound caller-controlled resource quantities.
- Never expose diagnostic causes, stack traces, or vendor errors in HTTP or GraphQL responses.
- Apply the same security controls to every representation of an operation.
- Don't branch on vendor error messages.

## Data and distributed correctness

- Don't run external effects inside a database transaction.
- Persist state changes and integration events atomically through an outbox.
- Keep consumer effects replay-safe.
- Don't synchronously fetch another bounded context's data without an ADR.
- Timeouts must bound the underlying work, not only the caller's wait.
- Don't add API versioning yet.

## Frontend async and state

- Give each kind of state one authoritative owner and derive combined values.
- Enforce shared command restrictions in the operation itself, and reserve availability before `await`.
- Separate cache publication from component feedback, and guard against stale-session responses.

## Comments

- Keep inline comments and JSDoc minimal. Document only non-obvious invariants or external constraints.
