# Read owners synchronously for access exports

Status: accepted in [#1365](https://github.com/rafaeltab/wallpaperdb/issues/1365), under [#162](https://github.com/rafaeltab/wallpaperdb/issues/162).

An Access export gives a User the data WallpaperDB holds about them. User owns the endpoint, but Wallpaper and Asset own part of the data. User asks both over HTTP while the request waits. This is an exception to the rule against routine synchronous reads across applications.

The export must show current authoritative state. A local model in User would copy more personal data, lag behind its owners, and need its own erasure. Reading JetStream or another service's database would bypass the owner. Exports are rare and the User is waiting for the answer, so a synchronous read fits.

## Coupling, timeout, and failure

- **Coupling**: User depends on two internal routes, one per owner. Each returns only its owner's records for one Profile ID, in pages. No Profile command depends on them.
- **Timeout**: One deadline of 10 seconds covers all pages from one owner. User reads both owners at the same time.
- **Failure and unavailability**: User returns 503 if any owner fails, times out, or answers unexpectedly. It never returns a partial export. The User retries; nothing is stored or retried in the background.
- **User erasure**: An erased User gets 410. User checks the erasure fence before and after it reads the owners, so an export that overlaps an erasure is discarded.
- **Consistency**: Each owner answers from its own current state. The export is not one snapshot across services.

## Service authentication

The calling service presents a bearer token that identifies it. The receiving service maps the token to the caller and decides what that caller may read. Tokens are per purpose, so the export token opens only the export routes. A receiver without a configured token refuses every call.

Internal routes live under `/internal/`, and the ingress does not forward them. The Profile ID travels in the request body, because request URLs reach logs and traces.

## Considered options

- **Forward the User's session token**: Wallpaper already accepts it. It would tie the export to every owner's session settings, and calls without a User, such as snapshot reads, could not reuse it.
- **An asynchronous export job**: It suits very large accounts, but it needs stored exports of personal data with their own retention and erasure. Reconsider it if exports outgrow the deadline.
