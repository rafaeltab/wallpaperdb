# Replace a projection version

Use a new `PROJECTION_VERSION` when a change needs a new index. The old version keeps running, so traffic can go back to it.

Operator calls use `http://<gateway>:3004/internal/backfills` from the private network, with `GATEWAY_OPERATOR_TOKEN` as the bearer token. The ingress refuses them.

1. Deploy the new version next to the old one, with a higher `PROJECTION_VERSION`. Leave the `OPENSEARCH_*INDEX` variables unset.
2. Wait until its `/ready` returns 200. `GET /internal/backfills` shows the progress and why a run failed. `POST /internal/backfills/<source>` starts a run without waiting for the next automatic attempt.
3. Move traffic to the new version in steps.
4. Keep the old version running for 24 hours after it lost its last traffic. It still receives every change and deletion.
5. If something is wrong, move traffic back to the old version. Nothing else is needed.
6. After the 24 hours, stop the old version. Then delete its consumers and its indices. The new version logs the consumers it doesn't use when it starts.

Wallpapers uploaded through the Ingestor have no backfill, and neither have Asset capabilities until [#1372](https://github.com/rafaeltab/wallpaperdb/issues/1372) and colors until [#1370](https://github.com/rafaeltab/wallpaperdb/issues/1370). A new version finds them only in the events that the WALLPAPER and ASSET streams still hold.

Don't start a version again after it was stopped for longer than events are kept. It can have missed deletions. Deploy a new version instead.
