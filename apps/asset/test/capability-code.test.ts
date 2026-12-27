import { readdirSync } from 'node:fs';
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { capabilityCode, renditionCode } from '../scripts/capability-code.js';
import { functionalDetailTests } from './helpers/tags.js';

let directory: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'asset-capability-code-'));
  await cp('src', join(directory, 'src'), { recursive: true });
  // The bundler reads how strictly to compile from here.
  await cp('tsconfig.json', join(directory, 'tsconfig.json'));
  await symlink(join(process.cwd(), 'node_modules'), join(directory, 'node_modules'));
});
afterAll(() => rm(directory, { recursive: true, force: true }));

/** The identity of this service's code with one file changed. */
async function changed(
  file: string,
  change: (source: string) => string,
  identify = capabilityCode
) {
  const path = join(directory, 'src', file);
  const source = await readFile(path, 'utf8');
  const next = change(source);
  expect(next).not.toBe(source);
  await writeFile(path, next);
  try {
    return await identify(directory);
  } finally {
    await writeFile(path, source);
  }
}

describe('the capability code of a build', functionalDetailTests, () => {
  it.each([
    [
      'a fixed threshold',
      'capabilities/sources/rendition-motion.ts',
      'delayMs > 10',
      'delayMs > 20',
    ],
    [
      'an HDR path',
      'capabilities/sources/hdr-processing-paths.ts',
      "facts.mimeType === 'image/avif'",
      "facts.mimeType === 'image/heic'",
    ],
    ['the snapshot', 'capabilities/inspection/snapshot.ts', 'limitsIndex: ', 'limitsPosition: '],
  ])('differs when %s changes', async (_name, file, from, to) => {
    expect(await changed(file, (source) => source.replace(from, to))).not.toBe(
      await capabilityCode(process.cwd())
    );
  });

  it.each([
    ['a comment', 'capabilities/sources/rendition-motion.ts', '\n// Unrelated\n'],
    [
      'code that decides no capability',
      'capabilities/cleanup/index.ts',
      '\nexport const unrelated = 1;\n',
    ],
  ])('stays the same when %s changes', async (_name, file, added) => {
    expect(await changed(file, (source) => source + added)).toBe(
      await capabilityCode(process.cwd())
    );
  });
});

describe('the rendition code of a build', functionalDetailTests, () => {
  const current = () => renditionCode(process.cwd());
  const isolated = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter(
    (file) => file.endsWith('.mts') && file !== 'index.mts'
  );

  it.each(isolated)('covers the worker %s', async (file) => {
    const changedCode = await changed(
      file,
      (source) => `${source}\nprocess.exitCode = 1;\n`,
      renditionCode
    );
    expect(changedCode).not.toBe(await current());
  });

  it.each([
    ['an encoder setting', 'adapters/image/output-encoding.ts', 'quality: 90 }', 'quality: 91 }'],
    [
      'the check of finished output',
      'capabilities/sources/processing-facts.ts',
      'facts.orientation === 1',
      'facts.orientation !== 0',
    ],
    ['a worker', 'adapters/sources/rendition-worker.mts', "'centre'", "'north'"],
    ['an HDR tool setting', 'adapters/sources/hdr-avif.ts', 'speed: 6', 'speed: 5'],
    ['the gain-map worker', 'adapters/sources/gain-map-base-worker.mts', 'failOn', 'failOff'],
    ['the HDR WebP worker', 'adapters/sources/hdr-webp-worker.mts', 'lossless', 'nearLossless'],
  ])('differs when %s changes', async (_name, file, from, to) => {
    expect(await changed(file, (source) => source.replace(from, to), renditionCode)).not.toBe(
      await current()
    );
  });

  it.each([
    ['a comment', 'adapters/image/output-encoding.ts', '\n// Unrelated\n'],
    ['code that encodes nothing', 'http/renditions.ts', '\nexport const unrelated = 1;\n'],
  ])('stays the same when %s changes', async (_name, file, added) => {
    expect(await changed(file, (source) => source + added, renditionCode)).toBe(await current());
  });
});
