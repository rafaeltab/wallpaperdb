# Backfill projections from owner snapshots

Status: accepted in [#1368](https://github.com/rafaeltab/wallpaperdb/issues/1368), under [#162](https://github.com/rafaeltab/wallpaperdb/issues/162).

Events will be kept for a few days only, so a new Catalogue index can't be filled from them. Gateway fills it from the services that own the data, over HTTP. This is an exception to the rule against routine synchronous reads across applications. Events stay the only source of changes once the index is filled.

## Coupling, timeout, and failure

- **Coupling**: Gateway depends on one internal route per owned collection. Every owner serves it through `@wallpaperdb/backfill`, so authentication, page order, and responses are the same. No visitor request depends on an owner.
- **Timeout**: A page read ends after 30 seconds.
- **Failure and unavailability**: Gateway retries a page for a few minutes, then fails the run and starts it again later. A new index keeps its Gateway out of traffic until all its backfills complete, so visitors never see part of a Catalogue. Gateways on existing indices don't notice.

## Deletions

Owners leave deleted entities out, and Gateway learns about deletions from events. Asset is the exception and returns ended Assets. A Wallpaper can outlast its Asset, and a new index would otherwise keep its contributor. An ended Asset is only an ID, a revision and a time.

Gateway attaches its consumers before it reads the first page. A deletion that overtakes a page leaves a tombstone that rejects the older snapshot, but only for 14 days. Gateway therefore writes a page within five minutes of asking for it, and otherwise reads it again. It never stores a page or a cursor. After a restart the run begins at the first page. This also keeps Profile IDs out of the stored progress.

A version that is stopped for longer than events are kept can miss deletions. Fill a new index instead of starting that version again.

## Considered options

- **Resume from a stored cursor**: It saves reads after a restart, but a cursor holds a Profile ID and needs its own retention. Reconsider it if a complete run takes hours.
- **Return deleted entities from every owner**: Erased Profiles would have to stay listed in the owner, which defeats their erasure.
- **Let an operator start every backfill**: Caddy waits for Gateway, so a fresh stack would never open. Gateway starts required backfills itself, and an operator can start them again.
