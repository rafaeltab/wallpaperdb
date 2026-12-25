type Triple = readonly [number, number, number];
type Matrix = readonly [Triple, Triple, Triple];

type Axis = 0 | 1 | 2;

const dot = (a: Triple, b: Triple) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const column = (m: Matrix, k: Axis): Triple => [m[0][k], m[1][k], m[2][k]];
const apply = (m: Matrix, v: Triple): Triple => [dot(m[0], v), dot(m[1], v), dot(m[2], v)];
const transpose = (m: Matrix): Matrix => [column(m, 0), column(m, 1), column(m, 2)];
const multiply = (a: Matrix, b: Matrix): Matrix => {
  const columns = transpose(b);
  return [apply(columns, a[0]), apply(columns, a[1]), apply(columns, a[2])];
};
function inverse(m: Matrix): Matrix {
  const [[a, b, c], [d, e, f], [g, h, i]] = m;
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  return [
    [(e * i - f * h) / det, (c * h - b * i) / det, (b * f - c * e) / det],
    [(f * g - d * i) / det, (a * i - c * g) / det, (c * d - a * f) / det],
    [(d * h - e * g) / det, (b * g - a * h) / det, (a * e - b * d) / det],
  ];
}
const xyz = ([x, y]: readonly [number, number]): Triple => [x / y, 1, (1 - x - y) / y];

/** BT.709 and sRGB primaries with their D65 white point, as chromaticities. */
const primaries: Matrix = [xyz([0.64, 0.33]), xyz([0.3, 0.6]), xyz([0.15, 0.06])];
const d65 = xyz([0.3127, 0.329]);
/** The ICC profile connection space illuminant, as the header encodes it. */
const d50: Triple = [0.9642, 1, 0.8249];
const bradford: Matrix = [
  [0.8951, 0.2664, -0.1614],
  [-0.7502, 1.7135, 0.0367],
  [0.0389, -0.0685, 1.0296],
];

/** Linear RGB to XYZ relative to the D65 white, and its Bradford adaptation to D50. */
function colorimetry() {
  const unscaled = transpose(primaries);
  const scale = apply(inverse(unscaled), d65);
  const scaled = (row: Triple): Triple => [row[0] * scale[0], row[1] * scale[1], row[2] * scale[2]];
  const toXyz: Matrix = [scaled(unscaled[0]), scaled(unscaled[1]), scaled(unscaled[2])];
  const from = apply(bradford, d65);
  const to = apply(bradford, d50);
  const gains: Matrix = [
    [to[0] / from[0], 0, 0],
    [0, to[1] / from[1], 0],
    [0, 0, to[2] / from[2]],
  ];
  const adaptation = multiply(inverse(bradford), multiply(gains, bradford));
  return { adaptation, colorants: multiply(adaptation, toXyz) };
}

const fixed = (value: number) => Math.round(value * 65536);
function numbers(signature: string, values: readonly number[]) {
  const tag = Buffer.alloc(8 + values.length * 4);
  tag.write(signature, 'latin1');
  for (const [index, value] of values.entries()) tag.writeInt32BE(fixed(value), 8 + index * 4);
  return tag;
}
/** A `multiLocalizedUnicodeType` tag holding one US English string. */
function text(value: string) {
  const tag = Buffer.alloc(28 + value.length * 2);
  tag.write('mluc', 'latin1');
  tag.writeUInt32BE(1, 8);
  tag.writeUInt32BE(12, 12);
  tag.write('enUS', 16, 'latin1');
  tag.writeUInt32BE(value.length * 2, 20);
  tag.writeUInt32BE(28, 24);
  Buffer.from(value, 'utf16le').swap16().copy(tag, 28);
  return tag;
}
/** A `parametricCurveType` of function type 0: light = signal to the power of gamma. */
function power(gamma: number) {
  const tag = Buffer.alloc(16);
  tag.write('para', 'latin1');
  tag.writeInt32BE(fixed(gamma), 12);
  return tag;
}

/** An ICC version 4 display profile with sRGB primaries and a pure 2.2 power transfer, the
 * same bytes on every call. A file whose samples use that transfer must carry it: read as
 * standard sRGB, its shadows come out too dark. */
export function gamma22SrgbProfile(): Buffer {
  const { adaptation, colorants } = colorimetry();
  const curve = power(2.2);
  const bodies: readonly (readonly [string, Buffer])[] = [
    ['desc', text('sRGB primaries, gamma 2.2')],
    ['cprt', text('No copyright, use freely')],
    ['wtpt', numbers('XYZ ', d50)],
    ['chad', numbers('sf32', adaptation.flat())],
    ['rXYZ', numbers('XYZ ', column(colorants, 0))],
    ['gXYZ', numbers('XYZ ', column(colorants, 1))],
    ['bXYZ', numbers('XYZ ', column(colorants, 2))],
    ['rTRC', curve],
    ['gTRC', curve],
    ['bTRC', curve],
  ];
  const header = Buffer.alloc(128);
  header.writeUInt32BE(0x04400000, 8);
  header.write('mntrRGB XYZ ', 12, 'latin1');
  // A fixed creation date keeps the bytes independent of the clock.
  for (const [index, part] of [2020, 1, 1, 0, 0, 0].entries())
    header.writeUInt16BE(part, 24 + index * 2);
  header.write('acsp', 36, 'latin1');
  for (const [index, value] of d50.entries()) header.writeInt32BE(fixed(value), 68 + index * 4);
  const table = Buffer.alloc(4 + bodies.length * 12);
  table.writeUInt32BE(bodies.length);
  const data: Buffer[] = [];
  const placed = new Map<Buffer, number>();
  let offset = header.length + table.length;
  for (const [index, [signature, body]] of bodies.entries()) {
    let at = placed.get(body);
    if (at === undefined) {
      at = offset;
      placed.set(body, at);
      const padded = Buffer.alloc(Math.ceil(body.length / 4) * 4);
      body.copy(padded);
      data.push(padded);
      offset += padded.length;
    }
    table.write(signature, 4 + index * 12, 'latin1');
    table.writeUInt32BE(at, 8 + index * 12);
    table.writeUInt32BE(body.length, 12 + index * 12);
  }
  header.writeUInt32BE(offset);
  return Buffer.concat([header, table, ...data]);
}
