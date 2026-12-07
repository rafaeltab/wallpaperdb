# Invalid Rendition request

Status `400`. The Asset service could not parse the [Rendition request](../../apps/asset/GLOSSARY.md). Selectors are unknown, repeated, malformed or conflicting; for example `w` and `width` together, or `padding` without `fit=contain`.

Correct the query before retrying. The response is `Cache-Control: no-store`. The [request normalizer](../../apps/asset/src/capabilities/sources/rendition-request.ts) defines the accepted values.
