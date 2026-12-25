# NATS stream setup

Run `make nats-setup-streams` after starting infrastructure and when upgrading an existing installation. The operation updates subjects and retention age in place without deleting streams or their retained messages.

Wallpaper source history must remain available for replay. The former one-year wallpaper limit can already have expired events; removing that limit cannot recover them. Unlimited age is provisional until [issue #1372](https://github.com/rafaeltab/wallpaperdb/issues/1372).

Profile events expire after 7 days because they hold personal data. A consumer that is down for longer loses events, including deletions. During a long outage, raise the `max_age` of `PROFILE` before the oldest unread event expires. Setup keeps a longer limit, replaces an unlimited one and refuses a shorter one. If Gateway was down for longer than the limit, [deploy a new projection version](../../../apps/gateway/docs/projection-versions.md).

Read the relevant [context decisions](../../../GLOSSARY-MAP.md) before changing message limits, replacing a durable consumer, or replaying source history. Stream definitions live in [setup-streams.sh](setup-streams.sh); do not maintain a second copy here.
