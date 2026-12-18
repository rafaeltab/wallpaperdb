# Frontend design

Scope: browser application code and shared frontend/UI modules.

## State ownership

- Give each kind of state one authoritative owner. The query layer owns the saved server data and request activity it manages; the router owns URL state; the authentication provider owns authentication state; editors own unsaved drafts and editing sessions.
- Derive combined values such as `canSave` from those owners. Don't keep synchronized copies of request activity in an editor or React state.
- An editor's captured base value and version change only when its editing policy adopts or rebases onto newer server data, not while the user edits.

## Feature interfaces

- Features depend on each other only through deliberately public entries, without cycles.
- Adapter files are private unless listed as public in the [feature architecture check](../../apps/web/test/features/feature-architecture.ts).

## Command coordination

- Enforce shared command restrictions in the operation that accepts and executes the commands. Disabled controls communicate availability; they must not be the only enforcement.
- When overlapping commands are disallowed, reserve availability before any `await`. Every restricted caller uses the same coordination owner, which releases it when the operation finishes.
- Choose rejection, queuing, or concurrency deliberately, and scope the restriction to the affected resource. For example, name and picture updates for one Profile may share a restriction while updates to different Profiles proceed concurrently.

## Request and UI lifetimes

- Each accepted request keeps its command and owner. Decide whether it survives navigation and where its result may be published.
- Separate cache publication from component feedback. A response may update its original valid cache after the editor unmounts; toasts, focus changes, and local feedback belong to the originating UI lifetime. Release UI-owned timers and subscriptions when that lifetime ends.
- Responses from an earlier session must not overwrite a replacement session's cache or update its UI. Identify request ownership independently of the current rendered component or a reused profile identifier.
