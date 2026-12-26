import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { build, type BuildOptions } from 'esbuild';

const adapters = 'src/adapters';

/** The image workers in the source, by the name their callers resolve. The build ships these and
 * the rendition code covers these, so a new worker cannot reach one without the other. */
export const imageWorkers = (root: string) =>
  Object.fromEntries(
    readdirSync(join(root, adapters), { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.mts'))
      .sort()
      .map((file) => [basename(file, '.mts'), `${adapters}/${file}`])
  );

/** Identifies the code that the entry points reach; comments and unreachable code don't count. */
async function bundledCode(
  root: string,
  entry: Pick<BuildOptions, 'stdin' | 'entryPoints' | 'external'>
) {
  const { outputFiles } = await build({
    ...entry,
    absWorkingDir: root,
    platform: 'node',
    target: ['node22'],
    format: 'esm',
    outdir: 'dist',
    bundle: true,
    minify: true,
    write: false,
  });
  const hash = createHash('sha256');
  for (const { contents } of outputFiles) hash.update(contents);
  return hash.digest('hex');
}

/** Identifies the code that decides which capabilities an Asset has, so a build that changes it
 * has existing Assets compared again. A harmless change costs that comparison and nothing more. */
export const capabilityCode = (root: string) =>
  bundledCode(root, {
    stdin: {
      contents: `export { describeCapabilities } from './src/capabilities/inspection/index.js';`,
      resolveDir: root,
    },
    external: ['effect'],
  });

/** Identifies the code that turns a processing job into output and accepts it, so a build that changes it
 * stops confirming the output of earlier builds. A harmless change costs one new download. */
export const renditionCode = (root: string) =>
  bundledCode(root, {
    entryPoints: [
      'src/capabilities/sources/processing-facts.ts',
      'src/adapters/sources/rendition-processor.ts',
      ...Object.values(imageWorkers(root)),
    ],
    external: ['effect', 'sharp'],
  });
