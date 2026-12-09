import { once } from 'node:events';
import { createServer } from 'node:net';
import { parentPort, workerData } from 'node:worker_threads';

const { runProtocol }: typeof import('./protocol.js') = await import(workerData);

const server = createServer((socket) => {
  const disconnect = new AbortController();
  socket.once('close', () => disconnect.abort());
  socket.on('error', () => socket.destroy());
  socket.setEncoding('utf8');
  const write = (channel: string, value: string | number) => {
    if (!disconnect.signal.aborted) socket.write(`${channel}\0${value}\0`);
  };
  let request = '';
  function receive(chunk: string) {
    request += chunk;
    const [count, pid, fixture, ...args] = request.split('\0');
    if (args.length !== Number(count) + 1 || args.at(-1) !== '') return;
    socket.off('data', receive);
    args.pop();
    void runProtocol(
      { FACTORY_FIXTURE: fixture },
      [process.execPath, 't3', ...args],
      {
        log: (message) => write('stdout', `${message}\n`),
        error: (message) => write('stderr', `${message}\n`),
      },
      disconnect.signal,
      Number(pid)
    )
      .then((code) => write('exit', code))
      .catch((error: unknown) => {
        write(
          'stderr',
          `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`
        );
        write('exit', 1);
      })
      .finally(() => socket.end());
  }
  socket.on('data', receive);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
if (!address || typeof address === 'string') throw new Error('Missing T3 fixture address');
parentPort?.postMessage(address.port);
