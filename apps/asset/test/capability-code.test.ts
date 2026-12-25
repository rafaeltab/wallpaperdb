import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { capabilityCode } from '../scripts/capability-code.js';
import { functionalDetailTests } from './helpers/tags.js';

let directory: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'asset-capability-code-'));
  await cp('src/capabilities', join(directory, 'src/capabilities'), { recursive: true });
});
afterAll(() => rm(directory, { recursive: true, force: true }));

/** The identity of this service's code with one file changed. */
async function changed(file: string, change: (source: string) => string) {
  const path = join(directory, 'src/capabilities', file);
  const source = await readFile(path, 'utf8');
  const next = change(source);
  expect(next).not.toBe(source);
  await writeFile(path, next);
  try {
    return await capabilityCode(directory);
  } finally {
    await writeFile(path, source);
  }
}

describe('the capability code of a build', functionalDetailTests, () => {
  it.each([
    ['a fixed threshold', 'sources/rendition-motion.ts', 'delayMs > 10', 'delayMs > 20'],
    ['an HDR path', 'sources/hdr-qualification.ts', "'image/avif'", "'image/heic'"],
    ['the snapshot', 'inspection/snapshot.ts', 'limitsIndex: ', 'limitsPosition: '],
  ])('differs when %s changes', async (_name, file, from, to) => {
    expect(await changed(file, (source) => source.replace(from, to))).not.toBe(
      await capabilityCode(process.cwd())
    );
  });

  it.each([
    ['a comment', 'sources/rendition-motion.ts', '\n// Unrelated\n'],
    ['code that decides no capability', 'cleanup/index.ts', '\nexport const unrelated = 1;\n'],
  ])('stays the same when %s changes', async (_name, file, added) => {
    expect(await changed(file, (source) => source + added)).toBe(
      await capabilityCode(process.cwd())
    );
  });
});
