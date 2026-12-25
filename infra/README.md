# Local infrastructure

Docker Compose runs the shared development dependencies and the application containers. Caddy routes them behind one local ingress. Connection settings come from the generated environments.

## Constraints

- Tags is off by default because classification isn't implemented yet. Start it with `make apps-start SERVICE=tags`. Ingress doesn't wait for it.
- Caddy is a development routing aid, not a production gateway. A production ingress must meet the [admission decision](../apps/gateway/docs/adr/0003-weighted-ip-admission-with-bounded-fallback.md). No production ingress product is chosen.
- After restoring a backup, follow the [restore steps](restore.md) before opening the ingress. The backup can hold erased Users.
- `make infra-reset` deletes all data. It is not an upgrade path. Before replacing storage or replaying messages, read the [storage decision](../docs/adr/0003-use-seaweedfs-for-local-and-test-object-storage.md) and the affected context ADRs.
