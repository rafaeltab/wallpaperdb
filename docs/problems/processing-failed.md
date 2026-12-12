# Processing failed

Status 500, without `Retry-After`. The Asset service could not produce the requested Rendition from the recorded Source or stored bytes and facts, and the same request would fail the same way again. Examples are bytes that no longer match their recorded facts, a Source the native processor cannot decode or encode, and generated output whose facts disagree with the request. The Asset service logs the failure for its operators.

Retrying the request does not help. Other Renditions of the Asset, including its exact original bytes, may still be available. Delivery responses are `Cache-Control: no-store` and omit internal causes.
