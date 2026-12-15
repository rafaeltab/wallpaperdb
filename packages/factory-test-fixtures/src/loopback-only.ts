import { afterAll, afterEach } from 'vitest';

const send = globalThis.fetch;
const loopback = /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/;
const reached: string[] = [];

// The Factory writes to the GitHub it is pointed at, and without an address that is the real one.
// Its client reports a failed request as an unavailable GitHub, so refusing the request alone
// would let a test pass.
globalThis.fetch = async (input, init) => {
  const { hostname } = new URL(input instanceof Request ? input.url : input);
  if (loopback.test(hostname)) return send(input, init);
  // This reserved domain never resolves, and stands for a service that a test leaves out.
  if (!hostname.endsWith('.invalid')) reached.push(hostname);
  throw new Error(`A test tried to reach ${hostname}. Tests reach only the loopback interface.`);
};

// A Factory process that a test starts inherits this address, where nothing listens.
process.env.FACTORY_GITHUB_API_URL = 'http://127.0.0.1:9';

function verify() {
  const hosts = [...new Set(reached.splice(0))];
  if (hosts.length > 0)
    throw new Error(
      `A test tried to reach ${hosts.join(', ')}. Start the Factory with the environment of its simulated GitHub.`
    );
}
afterEach(verify);
afterAll(verify);
