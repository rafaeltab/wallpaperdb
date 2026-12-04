# Factory workflows

The [implementation adapter](../../apps/factory/src/adapters/t3/implementation.ts), [stage dispatcher](../../apps/factory/src/adapters/t3/stages.ts) and [restack adapter](../../apps/factory/src/adapters/t3/restack.ts) select these workflows explicitly.

Stage upstream skill updates in a temporary directory, preserve local edits and reconcile the [source lock](../../skills-lock.json). Its paths identify the upstream sources.
