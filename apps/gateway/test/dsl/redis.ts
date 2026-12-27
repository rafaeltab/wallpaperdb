import { RedisQuotaClusterProtocol } from './protocols/redis-protocol.js';

export const redisDsl = {
  cluster: () => new RedisQuotaClusterProtocol(),
};
