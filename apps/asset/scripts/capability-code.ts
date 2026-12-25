import { createHash } from 'node:crypto';
import { build, type BuildOptions } from 'esbuild';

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
      'src/adapters/sources/rendition-worker.mts',
      'src/adapters/sources/hdr-webp-worker.mts',
      'src/adapters/sources/gain-map-base-worker.mts',
    ],
    external: ['effect', 'sharp'],
  });
