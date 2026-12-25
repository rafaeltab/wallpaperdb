import { build, type Plugin } from 'esbuild';
import { capabilityCode, renditionCode } from './scripts/capability-code.ts';

function externalizeExceptWorkspaces() {
  return {
    name: 'externalize-except-workspaces',
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.path.startsWith('.')) {
          return;
        }

        const isWallpaperDbPackage = args.path.startsWith('@wallpaperdb');
        if (isWallpaperDbPackage) {
          return;
        }

        return { path: args.path, external: true };
      });
    },
  } satisfies Plugin;
}

await build({
  entryPoints: {
    index: 'src/index.mts',
    'inspect-worker': 'src/adapters/sources/inspect-worker.mts',
    'rendition-worker': 'src/adapters/sources/rendition-worker.mts',
    'hdr-webp-worker': 'src/adapters/sources/hdr-webp-worker.mts',
    'hdr-sdr-still-worker': 'src/adapters/sources/hdr-sdr-still-worker.mts',
    'gain-map-base-worker': 'src/adapters/sources/gain-map-base-worker.mts',
    'supplementary-worker': 'src/adapters/inspection/supplementary-worker.mts',
  },
  platform: 'node',
  target: ['node22'],
  bundle: true,
  splitting: true,
  outdir: 'dist',
  outExtension: { '.js': '.mjs' },
  format: 'esm',
  sourcemap: true,
  minify: false,
  logLevel: 'info',

  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
    'process.env.ASSET_CAPABILITY_CODE': JSON.stringify(await capabilityCode(process.cwd())),
    'process.env.ASSET_RENDITION_CODE': JSON.stringify(await renditionCode(process.cwd())),
  },

  loader: {
    '.json': 'json',
  },
  plugins: [externalizeExceptWorkspaces()],
});
