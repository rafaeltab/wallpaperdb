import { Effect } from 'effect';
import {
  BackfillOwnerServerProtocol,
  backfillCollections,
  backfillOperator,
  callBackfillHttp,
  createInProcessBackfill,
  defaultBackfillSourceToken,
  defaultOperatorToken,
  profilePagesOf,
} from './protocols/backfill-protocol.js';
import { ControlledBackfillStore } from './protocols/controlled-backfills.js';

export const backfillDsl = {
  operator: backfillOperator,
  defaultOperatorToken,
  defaultSourceToken: defaultBackfillSourceToken,
  profilePagesOf,
  inProcess: createInProcessBackfill,
  controlledStore: (required: readonly string[] = ['profiles']) =>
    Effect.sync(() => new ControlledBackfillStore(required)),
  http: callBackfillHttp,
  ownerServer: () => new BackfillOwnerServerProtocol(),
  collections: backfillCollections,
};
