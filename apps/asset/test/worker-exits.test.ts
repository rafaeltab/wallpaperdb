import { describe, expect, it } from 'vitest';
import {
  persistentWorkerExits,
  workerExitFor,
  workerExits,
} from '../src/adapters/sources/worker-exits.js';
import { drivenAdapterUnitTests } from './helpers/tags.js';

const systemError = (code: string) => Object.assign(new Error(`${code}: failed`), { code });

describe('rendition worker exits', drivenAdapterUnitTests, () => {
  it.each([
    ['a Node system error while staging', systemError('ENOSPC')],
    ['descriptor exhaustion', systemError('EMFILE')],
    [
      'a libvips write on a full disk',
      new Error('/stage/frames.v: write error\nunix error: No space left on device'),
    ],
    [
      'a libvips open failure',
      new Error('/stage/output: unable to open for write\nunix error: Permission denied'),
    ],
    ['a libvips allocation failure', new Error('vips_malloc: out of memory --- size == 1048576')],
    ['a Node buffer allocation failure', new RangeError('Array buffer allocation failed')],
    [
      'a Node native allocation failure',
      Object.assign(new Error('Failed to allocate memory'), {
        code: 'ERR_MEMORY_ALLOCATION_FAILED',
      }),
    ],
  ])('keeps %s retryable', (_name, error) => {
    expect(workerExitFor(error)).toBe(workerExits.environment);
    expect(persistentWorkerExits.has(workerExitFor(error))).toBe(false);
  });

  it.each([
    ['a truncated PNG', new Error('pngload_buffer: end of stream')],
    ['an unreadable header', new Error('Input buffer contains unsupported image format')],
  ])('marks %s as a persistent processing failure', (_name, error) => {
    expect(workerExitFor(error)).toBe(workerExits.processing);
    expect(persistentWorkerExits.has(workerExitFor(error))).toBe(true);
  });

  it("never treats Node's own crash codes as a rejection of the bytes", () => {
    for (const code of [1, 2, 3, 4, 5, 6, 7, 9, 10, 12, 13, 14, null])
      expect(persistentWorkerExits.has(code)).toBe(false);
  });
});
