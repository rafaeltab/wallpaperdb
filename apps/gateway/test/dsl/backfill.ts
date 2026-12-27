import { Effect } from 'effect';
import { ControlledBackfillStore } from '../helpers/controlled-backfills.js';
import {
  backfillCollections,
  backfillOperator,
  BackfillOwnerServerProtocol,
  callBackfillHttp,
  createInProcessBackfill,
  defaultBackfillSourceToken,
  defaultOperatorToken,
  profilePagesOf,
} from './protocols/backfill-protocol.js';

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
