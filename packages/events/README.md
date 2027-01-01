# Event contracts

Services share [validated event schemas](src/schemas/index.ts), including logical Asset references and retained formats. Import the [envelope reconciler](src/envelope/index.ts) from `@wallpaperdb/events/envelope` to check structured and binary CloudEvent metadata against a decoded event. The [package exports](package.json) list the public imports.

The consumer supplies its metadata decoder and owns source and time policy, normalization, legacy fallback and domain translation. Each application owns broker connections, retries, quarantine, acknowledgements and shutdown. Consult [CODING_STANDARDS.md](../../CODING_STANDARDS.md) before changing contracts shared by independent deployments.
