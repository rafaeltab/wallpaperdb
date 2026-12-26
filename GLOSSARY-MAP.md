# Context Map

## Contexts

- [User](./apps/user/GLOSSARY.md) - owns Profiles and their community-facing identity
- [Gateway Catalogue](./apps/gateway/GLOSSARY.md) - owns public wallpaper discovery and its interpretations of contributor Profiles
- [Wallpaper](./apps/wallpaper/GLOSSARY.md) - owns Wallpaper creation, contributor facts and publication using confirmed Asset references

Additional contexts are documented lazily as their domain language is resolved.

- [Wallpaper color extraction](./apps/color-extractor/GLOSSARY.md) - owns stable measurements of the first Default Source's color distribution

- [Asset](./apps/asset/GLOSSARY.md) - owns stable Assets, immutable Sources, Materialized renditions and public Rendition delivery. [ADR 0012](./docs/adr/0012-own-stable-assets-and-immutable-sources-in-media.md) records the ownership decision.

- [Tagging](./apps/tags/GLOSSARY.md) - reserved for wallpaper classification; domain language remains undefined

## Operational contexts

- [Testing](./TESTING_GLOSSARY.md) - defines test scopes, types, purposes, boundaries, runtimes, runners, and mutation-testing terminology for repository work.

- [Software Factory](./apps/factory/GLOSSARY.md) - owns issue admission, execution progress and verified PR readiness for repository development. It is separate from the WallpaperDB product contexts. Its [local ADRs](./apps/factory/docs/adr/) record orchestration authority, recovery trade-offs and dependency-stack policy.

## Existing implementation relationships

- **User -> Gateway**: User publishes Profile events; Gateway projects public Profile reads and search into GraphQL.
- **Wallpaper and User -> Asset**: Each application requests Asset creation through durable commands and stores the confirmed Asset reference. Separate NATS credentials establish the Creating application's authority. See [ADR 0010](./docs/adr/0010-authenticate-media-owners-through-configured-identity-providers.md).
- **Creators -> Asset**: Asset verifies the configured identity provider's credentials and maps the authenticated subject into an Owner namespace. Matching Owners can add, replace and withdraw immutable Sources under the Source acceptance policy.
- **User -> Asset**: User unlinks a removed Profile picture and durably requests Asset deletion without waiting for Asset. See [ADR 0011](./docs/adr/0011-unlink-profile-pictures-before-asynchronous-media-deletion.md).
- **User -> Wallpaper and Asset**: User reads a User's Wallpapers and Assets from their owners for an Access export. See [ADR 0018](./docs/adr/0018-read-owners-synchronously-for-access-exports.md).
- **User -> Wallpaper and Asset**: User coordinates a User erasure. Wallpaper and Asset delete their part and confirm it. See [ADR 0017](./docs/adr/0017-bound-event-retention-and-rebuild-projections-from-authoritative-snapshots.md).
- **Wallpaper -> User**: User projects Wallpaper contributor facts to validate Biography embeds. They identify the contributor by Profile ID.
- **User -> Web**: User accepts authenticated Profile commands; Web presents and edits Profiles.
- **User <-> Web**: A [shared Markdown policy](./docs/adr/0005-share-the-profile-markdown-policy.md) keeps Biography acceptance and React rendering aligned.

- **Wallpaper -> Gateway**: Wallpaper publishes confirmed Wallpaper Asset references and contributor facts for public discovery.
- **Asset -> Gateway**: Asset publishes compact revisioned Delivery capabilities that establish Wallpaper discovery eligibility and Rendition filter support. Gateway interprets these facts without deriving codec support or relying on stored inventory.
- **Asset generation and delivery**: Asset materializes per-type `materialization.renditions` from accepted Sources and serves faithful Renditions from Sources or Materialized renditions under [the generation resolution](https://github.com/rafaeltab/wallpaperdb/issues/256#issuecomment-6320862525), with manual, pausable bulk application of policy changes.
- **Asset -> Color Extractor**: Asset announces the first Default Source for wallpaper color extraction and supplies purpose-specific analysis inputs. Recorded measurements retain Asset, Source, and analysis provenance across later default changes, replacements, and withdrawals.
- **Color Extractor -> Gateway**: Published matching-area and quality measurements provide the source for color-ranked discovery.
- **Owning contexts -> Gateway**: Gateway fills a new Catalogue index from the services that own the data. See [ADR 0019](./docs/adr/0019-backfill-projections-from-owner-snapshots.md).

## Accepted target relationships

- **Web -> Asset**: Web selects the Profile picture crop. Asset processes temporary HDR input and retains only the validated cropped output as an accepted Source; the SDR browser-editor path submits its processed crop for Asset acceptance. User retains the Profile reference and workflow. [ADR 0012](./docs/adr/0012-own-stable-assets-and-immutable-sources-in-media.md) replaces the old byte-ownership and transfer contracts.
