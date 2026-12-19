import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Capture } from './contract.js';

/** The package's `captures` directory, seen from this module's compiled location under `dist`. */
export const storedCapturesDirectory = fileURLToPath(new URL('../../../captures', import.meta.url));

/** Stores each capture as `<operation>.json`, replacing the one stored before. */
export async function writeCaptures(
  directory: string,
  captures: readonly Capture[]
): Promise<string[]> {
  await mkdir(directory, { recursive: true });
  return Promise.all(
    captures.map(async (capture) => {
      const file = join(directory, `${capture.operation}.json`);
      await writeFile(file, `${JSON.stringify(capture, null, 2)}\n`);
      return file;
    })
  );
}

export async function readCaptures(directory = storedCapturesDirectory): Promise<Capture[]> {
  const names = (await readdir(directory)).filter((name) => name.endsWith('.json')).sort();
  return Promise.all(
    names.map(async (name) => {
      const stored: unknown = JSON.parse(await readFile(join(directory, name), 'utf8'));
      if (!isCapture(stored)) throw new Error(`${name} is not a stored capture`);
      return stored;
    })
  );
}

function isCapture(value: unknown): value is Capture {
  return (
    typeof value === 'object' &&
    value !== null &&
    'operation' in value &&
    typeof value.operation === 'string' &&
    'exchanges' in value &&
    Array.isArray(value.exchanges)
  );
}
