**All nine artifacts tie at 12/12** — 19, 25, 34, 46, 53, 61, 77, 82, and 94. Every recorded group passed, and inspection agrees with the measured results. The primary scores distinguish none of the artifacts.

I found no concrete behavioral decision lost outside the probes. In particular, all nine preserve the trimmed caller spelling and root dot in DNS. Artifact 25 uses `toLowerCase()` only to recognize `localhost`. Artifacts 46 and 94 explicitly reject rooted IPv4 addresses, while the others reach the same result through the numeric-TLD rule. All nine propagate lookup errors directly without retry.

The supplied probe exercises the exported function with substituted DNS as agreed. The packets contain only implementation code, so whether those tests were added to the existing suite is unverified for all nine.
