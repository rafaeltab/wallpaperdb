import { displaySlope } from './srgb-transfer.js';
import { floatAt, valueAt } from './value-at.js';

/** Order in which JPEG stores a block's coefficients, by their row-major index. */
const zigzag = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20,
  13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52,
  45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
] as const;

// The typical luminance Huffman tables of ITU-T T.81, K.3 and K.5.
const dcLengths = [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
const dcSymbols = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const acLengths = [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d];
const acSymbols = [
  ...Buffer.from(
    '0102030004110512213141061351610722711432' +
      '8191a1082342b1c11552d1f02433627282090a161718191a25262728292a3435363738393a434445464748494a' +
      '535455565758595a636465666768696a737475767778797a838485868788898a92939495969798999aa2a3a4a5' +
      'a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae1e2e3e4e5e6e7e8e9eaf1f2f3' +
      'f4f5f6f7f8f9fa',
    'hex'
  ),
];

interface Code {
  readonly bits: number;
  readonly length: number;
}

function huffmanCodes(lengths: readonly number[], symbols: readonly number[]) {
  const codes = new Map<number, Code>();
  let bits = 0;
  let next = 0;
  for (const [index, count] of lengths.entries()) {
    for (let i = 0; i < count; i++)
      codes.set(valueAt(symbols, next++), { bits: bits++, length: index + 1 });
    bits <<= 1;
  }
  return (symbol: number): Code => {
    const code = codes.get(symbol);
    if (!code) throw new RangeError(`Missing JPEG Huffman symbol: ${symbol}`);
    return code;
  };
}
const dcCode = huffmanCodes(dcLengths, dcSymbols);
const acCode = huffmanCodes(acLengths, acSymbols);

/** The orthonormal 8-point DCT basis: `basis[u * 8 + x]`. */
const basis = Float64Array.from({ length: 64 }, (_, i) => {
  const u = i >> 3;
  return (u === 0 ? Math.SQRT1_2 : 1) * 0.5 * Math.cos(((2 * (i & 7) + 1) * u * Math.PI) / 16);
});

function forwardTransform(block: Float64Array, scratch: Float64Array) {
  const pass = (from: Float64Array, to: Float64Array) => {
    // Each pass also transposes, so two passes cover rows and columns.
    for (let u = 0; u < 8; u++)
      for (let row = 0; row < 8; row++) {
        let sum = 0;
        for (let x = 0; x < 8; x++) sum += floatAt(basis, u * 8 + x) * floatAt(from, row * 8 + x);
        to[u * 8 + row] = sum;
      }
  };
  pass(block, scratch);
  pass(scratch, block);
}

/** The exact 13-bit integer inverse of libjpeg's accurate decoder (`jidctint.c`), which its SIMD
 * versions reproduce: rows are samples 0 to 3, columns are coefficients. Samples 7 to 4 mirror
 * them with the odd coefficients negated. */
const inverseBasis = [
  [8192, 11363, 10703, 9633, 8192, 6437, 4433, 2260],
  [8192, 9633, 4433, -2259, -8192, -11362, -10704, -6436],
  [8192, 6437, -4433, -11362, -8192, 2261, 10704, 9633],
  [8192, 2260, -10703, -6436, 8192, 9633, -4433, -11363],
].map((row) => Float64Array.from(row));

function inverseTransform(block: Float64Array, scratch: Float64Array) {
  const pass = (from: Float64Array, to: Float64Array, step: number, bits: number) => {
    const other = 9 - step;
    const half = 2 ** (bits - 1);
    for (let line = 0; line < 8; line++)
      for (const [sample, row] of inverseBasis.entries()) {
        let even = half;
        let odd = 0;
        for (let u = 0; u < 8; u += 2) {
          even += floatAt(row, u) * floatAt(from, line * other + u * step);
          odd += floatAt(row, u + 1) * floatAt(from, line * other + (u + 1) * step);
        }
        to[line * other + sample * step] = Math.floor((even + odd) / 2 ** bits);
        to[line * other + (7 - sample) * step] = Math.floor((even - odd) / 2 ** bits);
      }
  };
  // Columns first, keeping two more bits, then rows.
  pass(block, scratch, 8, 11);
  pass(scratch, block, 1, 18);
}

/** How visible one code step is at each code, relative to other codes, as a squared weight. */
const visibility = Float64Array.from({ length: 256 }, (_, code) => (displaySlope(code) * 100) ** 2);

/** Baseline JPEG holds DC coefficients to [-1024, 1023] (diff <= 2047) and AC to [-1023, 1023]. */
const within = (index: number, value: number) =>
  Math.max(index === 0 ? -1024 : -1023, Math.min(1023, value));

/** The largest visible error a block may keep without a closer search. */
const acceptableError = 0.35;
/** An error that shows clearly: one code among the darkest few. */
const severeError = 1;
const maxStarts = 40;
/** Bounds the closer searches of one picture to a few seconds. */
const maxSearches = 1_000_000;

/** Finds coefficients whose decoded samples stay closest to the target. Rounding coefficients
 * moves samples by a code, which shows near black. Each round moves the input against the
 * remaining error, and the best round wins. The few blocks that stay too far off then
 * search the coefficients around them. */
function blockFitter(rounds: number) {
  const input = new Float64Array(64);
  const work = new Float64Array(64);
  const scratch = new Float64Array(64);
  const weight = new Float64Array(64);
  const coefficients = new Int16Array(64);
  const errors = new Float64Array(64);
  let worst = 0;
  let searches = maxSearches;

  /** Decodes coefficients and scores what they are off by, mostly by the worst sample. */
  const score = (target: Float64Array, from: Int16Array) => {
    work.set(from);
    inverseTransform(work, scratch);
    worst = 0;
    let total = 0;
    for (let i = 0; i < 64; i++) {
      const error = floatAt(target, i) - Math.max(0, Math.min(255, floatAt(work, i) + 128));
      errors[i] = error;
      const cost = floatAt(weight, i) * error * error;
      worst = Math.max(worst, cost);
      total += cost * cost;
    }
    return total;
  };

  const round = () => {
    for (let i = 0; i < 64; i++) work[i] = floatAt(input, i) - 128;
    forwardTransform(work, scratch);
    for (let i = 0; i < 64; i++) coefficients[i] = Math.round(within(i, floatAt(work, i)));
  };

  /** Steps single coefficients for as long as that helps, and returns the score reached. */
  const search = (target: Float64Array, block: Int16Array) => {
    let lowest = score(target, block);
    for (let next = 0, unchanged = 0; unchanged < 128 && searches > 0; next = (next + 1) % 128) {
      const index = next >> 1;
      const before = valueAt(block, index);
      block[index] = within(index, before + (next & 1 ? 1 : -1));
      searches--;
      const reached = score(target, block);
      if (reached < lowest) {
        lowest = reached;
        unchanged = 0;
        if (worst <= acceptableError) break;
      } else {
        block[index] = before;
        unchanged++;
      }
    }
    return score(target, block);
  };

  /** Searches from the best block found, then from nearby inputs while an error stands out. */
  const searchAround = (target: Float64Array, best: Int16Array) => {
    let lowest = search(target, best);
    let remaining = worst;
    for (let start = 1; start <= maxStarts && remaining > severeError && searches > 0; start++) {
      // A fixed scatter of up to half a code, different for every start.
      for (let i = 0; i < 64; i++)
        input[i] = floatAt(target, i) + (((i * 37 + 11) * (start * 29 + 7)) % 65) / 64 - 0.5;
      round();
      const reached = search(target, coefficients);
      if (reached >= lowest) continue;
      lowest = reached;
      remaining = worst;
      best.set(coefficients);
    }
  };

  return (target: Float64Array, best: Int16Array) => {
    let strongest = 0;
    for (let i = 0; i < 64; i++) {
      weight[i] = floatAt(visibility, floatAt(target, i));
      strongest = Math.max(strongest, floatAt(weight, i));
    }
    input.set(target);
    let lowest = Number.POSITIVE_INFINITY;
    let remaining = 0;
    for (let attempt = 0; attempt <= rounds; attempt++) {
      round();
      const next = score(target, coefficients);
      if (next < lowest) {
        lowest = next;
        remaining = worst;
        best.set(coefficients);
      }
      if (next === 0) return;
      for (let i = 0; i < 64; i++)
        input[i] = floatAt(input, i) + (0.5 * floatAt(errors, i) * floatAt(weight, i)) / strongest;
    }
    if (rounds > 0 && remaining > acceptableError) searchAround(target, best);
  };
}

function bitWriter() {
  const chunks: number[] = [];
  let held = 0;
  let count = 0;
  const write = ({ bits, length }: Code) => {
    for (let i = length - 1; i >= 0; i--) {
      held = (held << 1) | ((bits >> i) & 1);
      if (++count < 8) continue;
      chunks.push(held);
      // A data byte that looks like a marker is followed by a zero.
      if (held === 0xff) chunks.push(0);
      held = count = 0;
    }
  };
  return {
    write,
    end: () => {
      while (count > 0) write({ bits: 1, length: 1 });
      return Buffer.from(chunks);
    },
  };
}

function writeBlock(
  write: (code: Code) => void,
  coefficients: Int16Array,
  previousDc: number
): void {
  const amplitude = (value: number, length: number): Code => ({
    bits: value < 0 ? value + (1 << length) - 1 : value,
    length,
  });
  const sizeOf = (value: number) => 32 - Math.clz32(Math.abs(value));
  const difference = valueAt(coefficients, 0) - previousDc;
  write(dcCode(sizeOf(difference)));
  write(amplitude(difference, sizeOf(difference)));
  let zeros = 0;
  for (const index of zigzag.slice(1)) {
    const value = valueAt(coefficients, index);
    if (value === 0) {
      zeros++;
      continue;
    }
    for (; zeros > 15; zeros -= 16) write(acCode(0xf0));
    write(acCode((zeros << 4) | sizeOf(value)));
    write(amplitude(value, sizeOf(value)));
    zeros = 0;
  }
  if (zeros > 0) write(acCode(0));
}

export function jpegSegment(marker: number, ...parts: readonly Buffer[]): Buffer {
  const header = Buffer.from([0xff, marker, 0, 0]);
  header.writeUInt16BE(2 + parts.reduce((sum, part) => sum + part.length, 0), 2);
  return Buffer.concat([header, ...parts]);
}

const componentIds = [0x52, 0x47, 0x42] as const; // "RGB"
const adobeRgb = Buffer.concat([
  Buffer.from('Adobe', 'latin1'),
  Buffer.from([0, 100, 0, 0, 0, 0, 0]),
]);

/** The parts of a JPEG file that metadata segments go between. */
export interface JpegParts {
  /** The start marker and the segment that says how the samples are coded. */
  readonly head: Buffer;
  /** Everything that decodes the picture, up to and including the end marker. */
  readonly image: Buffer;
}

/** Codes RGB samples as a baseline JPEG without colour conversion or quantization, so decoded
 * samples differ from these only by rounding. More rounds bring dark samples closer. */
export function encodeRgbJpeg(
  samples: Uint8Array,
  size: number,
  { rounds }: { readonly rounds: number }
): JpegParts {
  const { write, end } = bitWriter();
  const approach = blockFitter(rounds);
  const target = new Float64Array(64);
  const coefficients = new Int16Array(64);
  const previousDc = [0, 0, 0];
  const inside = (at: number) => Math.min(at, size - 1);
  for (let top = 0; top < size; top += 8)
    for (let left = 0; left < size; left += 8)
      for (let channel = 0; channel < 3; channel++) {
        for (let i = 0; i < 64; i++)
          target[i] = valueAt(
            samples,
            (inside(top + (i >> 3)) * size + inside(left + (i & 7))) * 3 + channel
          );
        approach(target, coefficients);
        writeBlock(write, coefficients, valueAt(previousDc, channel));
        previousDc[channel] = valueAt(coefficients, 0);
      }
  const frame = Buffer.from([8, size >> 8, size & 255, size >> 8, size & 255, 3]);
  return {
    head: Buffer.concat([Buffer.from([0xff, 0xd8]), jpegSegment(0xee, adobeRgb)]),
    image: Buffer.concat([
      jpegSegment(0xdb, Buffer.from([0]), Buffer.alloc(64, 1)),
      jpegSegment(0xc0, frame, Buffer.from(componentIds.flatMap((id) => [id, 0x11, 0]))),
      jpegSegment(0xc4, Buffer.from([0x00, ...dcLengths, ...dcSymbols])),
      jpegSegment(0xc4, Buffer.from([0x10, ...acLengths, ...acSymbols])),
      jpegSegment(0xda, Buffer.from([3, ...componentIds.flatMap((id) => [id, 0]), 0, 63, 0])),
      end(),
      Buffer.from([0xff, 0xd9]),
    ]),
  };
}
