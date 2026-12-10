# Unsupported Rendition

Status `422`. The request is well formed, but no active Source can satisfy every requested characteristic through exact Source delivery or a qualified processing path. Unknown facts never qualify a transformation or unproven characteristic. The service does not enlarge Sources (including the entire `contain` canvas), silently clamp zero dimensions, change aspect ratios with omitted fit beyond the allowed one-pixel pair correction, discard explicitly requested `transparent` padding for formats without alpha such as JPEG (even with `transparency=coerce`), or weaken preservation.

Request inherited or preserved characteristics, dimensions within Source and processing limits, an explicit `fit` mode (`inside`, `contain`, `cover`, or `fill`), an alpha-capable format for `padding=transparent`, or another supported combination. The response is `Cache-Control: no-store`.
