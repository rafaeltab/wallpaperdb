# Metadata pending

Status 503 with `Retry-After`. Supplementary inspection has not yet produced usable facts for a Source required by this request (the Default Source on `GET /assets/:assetId/metadata`, or a blocking Source on `GET`/`HEAD /assets/:assetId`). Reading metadata or requesting delivery does not start, restart or wait for inspection.

Retry after the indicated number of seconds. Exact original delivery that does not depend on missing facts, other ready Sources, and the separate capabilities read remain available meanwhile.
