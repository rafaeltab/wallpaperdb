import {
  ControlledNatsProjection,
  NatsBrokerProtocol,
  startNatsBrokerProxy,
} from './protocols/nats-protocol.js';

export const natsDsl = {
  broker: (options?: { defaultStreams?: boolean }) => new NatsBrokerProtocol(options),
  controlledProjection: () => new ControlledNatsProjection(),
  proxy: startNatsBrokerProxy,
};
