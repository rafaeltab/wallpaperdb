// Captured from `t3 thread start --json` in T3 0.1.18-nightly.20261219.6465. It exited 1
// and created no thread after the server rejected the arguments with JSON-RPC -32602.
export const argumentsRefusedStderr =
  "The server refused the arguments: Invalid parameters for tool 't3_thread_launch': Expected a string matching the RegExp ^[a-zA-Z][a-zA-Z0-9_-]*$ at [\"modelSelection\"][\"instanceId\"]\n";

// The same CLI's form for every other JSON-RPC error code. It drops the code, so it can
// also follow a tool that already ran.
export const requestRefusedStderr = 'The server refused the request: Internal error\n';
