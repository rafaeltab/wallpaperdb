import type { Capture, CapturedExchange } from '../../src/capture/index.js';

type Headers = Readonly<Record<string, string>>;

/** GitHub writes times to the second, as in `2026-12-11T07:42:11Z`. */
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

function kindOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'string' && timestamp.test(value)) return 'timestamp';
  return typeof value;
}

const typeName = (value: unknown) =>
  typeof value === 'object' && value !== null && '__typename' in value
    ? value.__typename
    : undefined;

function elementDifferences(element: unknown, captured: readonly unknown[], path: string) {
  const comparable = captured.filter((candidate) => typeName(candidate) === typeName(element));
  if (comparable.length === 0) return [`${path}: the capture has no element of this type`];
  return comparable
    .map((candidate) => shapeDifferences(element, candidate, path))
    .reduce((fewest, differences) => (differences.length < fewest.length ? differences : fewest));
}

function listDifferences(answered: readonly unknown[], captured: readonly unknown[], path: string) {
  if (answered.length === 0 && captured.length > 0) {
    return [`${path}: empty instead of the captured elements`];
  }
  if (answered.length > 0 && captured.length === 0) {
    return [`${path}: elements instead of the captured empty list`];
  }
  return answered.flatMap((element, index) =>
    elementDifferences(element, captured, `${path}.${index}`)
  );
}

function objectDifferences(answered: object, captured: object, path: string): string[] {
  const [mine, theirs] = [Object.entries(answered), Object.entries(captured)];
  const known = new Map(theirs);
  const missing = theirs
    .filter(([key]) => !(key in answered))
    .map(([key]) => `${path}.${key}: missing`);
  return [
    ...missing,
    ...mine.flatMap(([key, value]) =>
      known.has(key)
        ? shapeDifferences(value, known.get(key), `${path}.${key}`)
        : [`${path}.${key}: not in the capture`]
    ),
  ];
}

/**
 * Lists where an answer differs in shape from the captured one. Values are free to differ. Fields,
 * their types, whether they are null, whether a list is empty and how a time is written are not. A
 * list element is compared with the captured elements of its `__typename` and passes when it has
 * the shape of one of them.
 */
export function shapeDifferences(answered: unknown, captured: unknown, path = '$'): string[] {
  const [mine, theirs] = [kindOf(answered), kindOf(captured)];
  if (mine !== theirs) return [`${path}: ${mine} instead of the captured ${theirs}`];
  if (Array.isArray(answered)) return listDifferences(answered, captured as unknown[], path);
  if (mine === 'object') return objectDifferences(answered as object, captured as object, path);
  return [];
}

const withoutNumbers = (text: string) => text.replace(/\d+/g, '0');
const quoted = (value: string | undefined) => (value === undefined ? 'nothing' : `"${value}"`);

function documentOf(body: unknown): unknown {
  return typeof body === 'object' && body !== null && 'query' in body ? body.query : undefined;
}

/** The request the SDK builds must not have changed: only identifiers in it are free to differ. */
function requestDifferences(
  sent: CapturedExchange['request'],
  captured: CapturedExchange['request']
) {
  const names = [...new Set([...Object.keys(sent.headers), ...Object.keys(captured.headers)])];
  return [
    ...(sent.method === captured.method
      ? []
      : [`: ${sent.method} instead of the captured ${captured.method}`]),
    ...(withoutNumbers(sent.path) === withoutNumbers(captured.path)
      ? []
      : [`: path ${sent.path} instead of the captured ${captured.path}`]),
    ...names
      .filter((name) => sent.headers[name] !== captured.headers[name])
      .map(
        (name) =>
          `: header ${name} is ${quoted(sent.headers[name])} instead of the captured ${quoted(captured.headers[name])}`
      ),
    ...(documentOf(sent.body) === documentOf(captured.body)
      ? []
      : [': the GraphQL document is not the captured one']),
    ...shapeDifferences(sent.body, captured.body).map((difference) => ` body ${difference}`),
  ];
}

/** A page a `link` header announces is served by whichever GitHub answered, at its own address. */
const withoutAddresses = (text: string) => text.replace(/<https?:\/\/[^/>]+/g, '<address');
const format = (header: string) => withoutNumbers(withoutAddresses(header));

function answeredHeaderDifferences(answered: Headers, captured: Headers): string[] {
  return Object.entries(answered).flatMap(([name, value]) => {
    if (!(name in captured)) return [`: header ${name} is not in the capture`];
    return format(value) === format(captured[name])
      ? []
      : [`: header ${name} is ${quoted(value)} instead of the captured ${quoted(captured[name])}`];
  });
}

/** A simulated answer may leave out headers GitHub sends, but may not invent or reformat one. */
function responseDifferences(
  answered: CapturedExchange['response'],
  captured: CapturedExchange['response']
) {
  return [
    ...(answered.status === captured.status
      ? []
      : [`: status ${answered.status} instead of the captured ${captured.status}`]),
    ...answeredHeaderDifferences(answered.headers, captured.headers),
    ...shapeDifferences(answered.body, captured.body).map((difference) => ` body ${difference}`),
  ];
}

/**
 * Lists where a capture of the simulated GitHub differs from the capture of the real one: a request
 * the SDK no longer builds the same way, or an answer of another status, header format or shape.
 */
export function captureDifferences(simulated: Capture, captured: Capture): string[] {
  if (simulated.exchanges.length !== captured.exchanges.length) {
    return [
      `${simulated.exchanges.length} exchanges instead of the captured ${captured.exchanges.length}`,
    ];
  }
  return simulated.exchanges.flatMap(({ request, response }, index) => [
    ...requestDifferences(request, captured.exchanges[index].request).map(
      (difference) => `request ${index + 1}${difference}`
    ),
    ...responseDifferences(response, captured.exchanges[index].response).map(
      (difference) => `response ${index + 1}${difference}`
    ),
  ]);
}
