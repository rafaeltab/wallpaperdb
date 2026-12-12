# Output limit exceeded

Status `422`, without `Retry-After`. The generated Rendition exceeded the configured maximum encoded output byte limit (64 MiB by default for generated wallpapers). The request failed before success headers were sent, and any transient output was discarded.

Request smaller dimensions or another qualified representation. Exact Source no-ops are governed by Source admission limits rather than derived-delivery output caps. The response is `Cache-Control: no-store`.
