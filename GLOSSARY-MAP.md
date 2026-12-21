# Context Map

## Contexts

- [User](./apps/user/GLOSSARY.md) - owns Profiles and their community-facing identity
- [Gateway Catalogue](./apps/gateway/GLOSSARY.md) - owns public wallpaper discovery and its interpretations of contributor Profiles
- [Wallpaper Ingestion (legacy)](./apps/ingestor/GLOSSARY.md) - owns the older upload path and its producer-owned originals
- [Wallpaper](./apps/wallpaper/GLOSSARY.md) - owns new Wallpaper creation, contributor facts and publication using confirmed Asset references

Additional contexts are documented lazily as their domain language is resolved.

- [Wallpaper color extraction](./apps/color-extractor/GLOSSARY.md) - owns stable measurements of the first Default Source's color distribution

- [Wallpaper variant generation (legacy)](./apps/variant-generator/GLOSSARY.md) - currently produces lower-resolution wallpaper variants; the [accepted generation policy](https://github.com/rafaeltab/wallpaperdb/issues/256#issuecomment-6320862525) moves generation ownership to the Asset service with per-type desired requests and deliberate control of population-wide work

- [Asset](./apps/asset/GLOSSARY.md) - owns stable Assets and immutable Sources for the Wallpaper and User workflows delivered in [#456](https://github.com/rafaeltab/wallpaperdb/issues/456). [ADR 0012](./docs/adr/0012-own-stable-assets-and-immutable-sources-in-media.md) records the ownership decision. The public Rendition API and the retirement of legacy delivery are tracked in [#250](https://github.com/rafaeltab/wallpaperdb/issues/250) and [#458](https://github.com/rafaeltab/wallpaperdb/issues/458).

- [Tagging](./apps/tags/GLOSSARY.md) - reserved for wallpaper classification; domain language remains undefined

## Operational contexts

- [Testing](./TESTING_GLOSSARY.md) - defines test scopes, types, purposes, boundaries, runtimes, runners, and mutation-testing terminology for repository work.

- [Software Factory](./apps/factory/GLOSSARY.md) - owns issue admission, execution progress and verified PR readiness for repository development. It is separate from the WallpaperDB product contexts. Its [local ADRs](./apps/factory/docs/adr/) record orchestration authority, recovery trade-offs and dependency-stack policy.

## Existing implementation relationships

- **User -> Gateway**: User publishes Profile events; Gateway projects public Profile reads and search into GraphQL.
- **Wallpaper and User -> Asset**: Each application requests Asset creation through durable commands and stores the confirmed Asset reference. Separate NATS credentials establish the Creating application's authority. See [ADR 0010](./docs/adr/0010-authenticate-media-owners-through-configured-identity-providers.md).
- **Creators -> Asset**: Asset verifies the configured identity provider's credentials and maps the authenticated subject into an Owner namespace. Matching Owners can add, replace and withdraw immutable Sources under the Source acceptance policy.
- **User -> Asset**: User unlinks a removed Profile picture and durably requests Asset deletion without waiting for Asset. See [ADR 0011](./docs/adr/0011-unlink-profile-pictures-before-asynchronous-media-deletion.md).
- **Asset -> User (legacy picture delivery)**: The legacy public picture route checks availability with User. Stable Asset delivery will use Asset's own lifecycle state. See [#250](https://github.com/rafaeltab/wallpaperdb/issues/250).
- **Wallpaper and Ingestor -> User**: User projects Wallpaper contributor facts and legacy upload ownership facts to validate Biography embeds. Both identify the contributor by Profile ID.
- **User -> Web**: User accepts authenticated Profile commands; Web presents and edits Profiles.
- **User <-> Web**: A [shared Markdown policy](./docs/adr/0005-share-the-profile-markdown-policy.md) keeps Biography acceptance and React rendering aligned.

- **Ingestor -> Color Extractor**: Uploaded wallpaper events identify immutable originals for color extraction.
- **Color Extractor -> Gateway**: Published matching-area and quality measurements provide the source for color-ranked discovery.

- **Ingestor -> Variant Generator**: Uploaded wallpaper events identify originals for variant generation.
- **Variant Generator -> Asset**: Stored variant announcements supply renditions for delivery.

## Accepted target relationships

- **Web -> Asset**: Web selects the Profile picture crop. Asset processes temporary HDR input and retains only the validated cropped output as an accepted Source; the SDR browser-editor path submits its processed crop for Asset acceptance. User retains the Profile reference and workflow. [ADR 0012](./docs/adr/0012-own-stable-assets-and-immutable-sources-in-media.md) replaces the old byte-ownership and transfer contracts.
- **Asset generation and delivery**: The Asset service resolves per-type `materialization.renditions` through its shared Rendition request model, stores full-frame proportional outputs from Sources and selects faithful Source/stored inputs using actual facts. [The generation resolution](https://github.com/rafaeltab/wallpaperdb/issues/256#issuecomment-6320862525) preserves SDR precedence and no enlargement, makes fit explicit for aspect-ratio changes and requires manual, pausable bulk application of policy changes. Delivery capabilities remain independent of stored inventory; #259 owns final schemas, measured budgets and acceptance.
- **Asset -> Gateway**: Compact revisioned Faithful Delivery capabilities establish availability and output characteristics, including qualified conversions, with Native coverage valid for those outputs. [The resolution](https://github.com/rafaeltab/wallpaperdb/issues/391#issuecomment-6313111831) preserves native browse size/shape requirements and replaces categorical source-only filtering. Gateway interprets Asset facts without deriving codec support or relying on stored inventory. Final event schema, sizing and validation remain #259 work.
- **Wallpaper -> Color Extractor**: Asset-established first-Default Source identity supplies the stable analysis reference. Recorded measurements retain Asset/Source/analysis provenance across later default changes, replacements and withdrawals; ordinary Source-byte retention remains separate. The [color algorithm](./docs/adr/0006-use-precomputed-color-utilities-with-three-quality-levels.md) is unchanged. Color Extractor persists these measurements durably to support authoritative Gateway backfill and deletes them when the Wallpaper or Asset is deleted; see [ADR 0017](./docs/adr/0017-bound-event-retention-and-rebuild-projections-from-authoritative-snapshots.md). Purpose-specific input access and final contracts belong to #259, without exposing Source inventory in the public capability announcement.
- **Owning contexts -> Gateway (projection rebuilds)**: User, Wallpaper, Asset, and Color Extractor expose internal chunked snapshot APIs so Gateway rebuilds OpenSearch projections without indefinite JetStream replay or direct database reads. See [ADR 0017](./docs/adr/0017-bound-event-retention-and-rebuild-projections-from-authoritative-snapshots.md).
- **User -> Wallpaper, Asset, and Gateway (User erasure)**: User orchestrates durable User erasure across contributed Wallpapers, Assets, and projections, while bounded JetStream streams age out naturally. See [ADR 0017](./docs/adr/0017-bound-event-retention-and-rebuild-projections-from-authoritative-snapshots.md).
