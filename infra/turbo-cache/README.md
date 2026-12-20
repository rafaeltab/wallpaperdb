# Turbo remote cache infrastructure

Declares the Railway project that runs the shared Turbo remote cache, so cache infrastructure changes are reviewed and deployed from pull requests. See the [self-hosted cache spec](https://github.com/rafaeltab/wallpaperdb/issues/1304) for the design.

## Capabilities

- Runs the upstream [ducktors/turborepo-remote-cache](https://github.com/ducktors/turborepo-remote-cache) server, pinned by image digest, behind a generated Railway domain with a health check.
- Stores artifacts in a Railway bucket that deletes them 14 days after their last change.
- Shows the Railway plan on pull requests and applies the definition on `main`. A plan that deletes or replaces resources fails instead of applying.

## Constraints

- Upgrade the server by changing the image digest in a pull request. Railway never updates the image on its own.
- The server's token list and signature key are set by hand on the Railway service. The definition preserves them, so their values never enter the repository.
- Removing the bucket from the definition doesn't delete it, and its region can't change.
