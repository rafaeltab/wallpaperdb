# Source uninspectable

Status 422, without `Retry-After`. Supplementary inspection determined that a Source required by this request (the Default Source on `GET /assets/:assetId/metadata`, or a blocking Source on `GET`/`HEAD /assets/:assetId`) has unreadable or unsupported bytes. The outcome is terminal for those immutable bytes.

Retrying will not change the result. The Owner can select another Default Source or replace the affected Source. Exact original delivery that does not depend on missing facts and other ready Sources are unaffected.
