# Asset not found

Status 404. The Asset does not exist, has been deleted, or has no accepted Source to describe or deliver. Lifecycle unavailability is reported before any inspection outcome. Public delivery checks lifecycle and Source membership before conditional requests, so a previously valid validator does not produce `304`.

Do not retry the same request. A deleted Asset never becomes available again; a new Asset has a different identity. Delivery responses are `Cache-Control: no-store`.
