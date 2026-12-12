# Inspection failed

Status 500, without `Retry-After`. Supplementary inspection of a Source required by this request (the Default Source on `GET /assets/:assetId/metadata`, or a blocking Source on `GET`/`HEAD /assets/:assetId`) exhausted its technical retries. The Asset service has notified its operators.

Retrying the request will not restart inspection. Facts become available after an operator deliberately recovers the inspection. Exact original delivery that does not depend on missing facts and other ready Sources remain available meanwhile.
