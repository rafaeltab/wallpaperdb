import { createHash } from 'node:crypto';
import { build } from 'esbuild';

/** Identifies the code that decides which capabilities an Asset has, so a build that changes it
 * has existing Assets compared again. A harmless change costs that comparison and nothing more. */
export async function capabilityCode(root: string) {
  const { outputFiles } = await build({
    stdin: {
      contents: `export { describeCapabilities } from './src/capabilities/inspection/snapshot.js';`,
      resolveDir: root,
    },
    absWorkingDir: root,
    platform: 'node',
    target: ['node22'],
    format: 'esm',
    bundle: true,
    minify: true,
    // Everything else is part of the code, workspace packages included.
    external: ['effect'],
    write: false,
  });
  const hash = createHash('sha256');
  for (const { contents } of outputFiles) hash.update(contents);
  return hash.digest('hex');
}
