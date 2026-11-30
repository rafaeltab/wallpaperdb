import { build, type Plugin } from 'esbuild';

function externalizeExceptWorkspaces() {
  return {
    name: 'externalize-except-workspaces',
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.path.startsWith('.')) {
          return;
        }

        if (args.path.startsWith('@wallpaperdb')) {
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
    'broker-worker': 'src/adapters/dependencies/broker-worker.mts',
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
  },
  loader: {
    '.json': 'json',
  },
  plugins: [externalizeExceptWorkspaces()],
});
