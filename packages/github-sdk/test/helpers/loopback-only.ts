const send = globalThis.fetch;

// Runs before every test file, so that no test can call the real GitHub or anything else outside
// this machine. Tests talk to servers they start on the loopback interface.
globalThis.fetch = async (input, init) => {
  const { hostname } = new URL(input instanceof Request ? input.url : input);
  if (hostname !== '127.0.0.1') {
    throw new Error(`A test tried to reach ${hostname}. Tests reach only the loopback interface.`);
  }
  return send(input, init);
};
