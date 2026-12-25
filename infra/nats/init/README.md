# NATS stream setup

Run `make nats-setup-streams` after starting infrastructure and when upgrading an existing installation. The operation updates subjects and retention age in place without deleting streams. Messages older than the limit expire.

Before the first run on an installation that kept events for longer, let every consumer of `WALLPAPER` and `ASSET` reach zero pending messages, then deploy a new [Gateway projection version](../../../apps/gateway/docs/projection-versions.md) and wait until it is ready. The older events can't be recovered afterwards.

`WALLPAPER`, `ASSET` and `PROFILE` drop events after 7 days, even unprocessed ones, because they hold personal data. A consumer that is down for longer loses events, including deletions. During a long outage, raise `max_age` on the affected stream before the oldest unread event expires, and set it back to 7 days afterwards. Services warn about a longer limit and refuse to start with a shorter one. If Gateway was down for longer than the limit, deploy a new projection version.

Read the relevant [context decisions](../../../GLOSSARY-MAP.md) before changing message limits, replacing a durable consumer, or replaying source history. Stream definitions live in [setup-streams.sh](setup-streams.sh); do not maintain a second copy here.
