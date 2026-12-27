import type { Config } from '../../src/config.js';
import {
  defaultGatewayBackfillToken,
  defaultGatewayOperatorToken,
  GatewayStackProtocol,
} from './protocols/gateway-protocol.js';

export const gatewayDsl = {
  backfillToken: defaultGatewayBackfillToken,
  operatorToken: defaultGatewayOperatorToken,
  withRealAdapters: (options?: { app?: boolean; configOverrides?: Partial<Config> }) =>
    new GatewayStackProtocol(options),
};
