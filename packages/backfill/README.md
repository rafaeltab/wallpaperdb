# Backfill

The contract that lets a projection, such as the Gateway Catalogue, rebuild from the services that own its data.

## Core capabilities

- Gives every owning service the same internal route, service authentication, page order, and response.
- Validates the pages a projection receives.

## What an owning service promises

- A page holds current state. Each entity's revision and snapshot come from the same read.
- The revision grows with every change to the entity, including its deletion. It is the version that the entity's events carry.
- Deleted entities are left out, or returned as ended. An owner returns them as ended when a projection without the deletion event would otherwise be wrong.
- The order is stable, and an entity never changes its position. An entity that exists during the whole backfill is therefore never skipped.

A projection attaches its event consumers before it reads the first page. Changes during the backfill then reach it as events.
