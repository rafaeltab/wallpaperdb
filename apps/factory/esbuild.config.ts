import { build, type Plugin } from 'esbuild';
const bundledPathPrefixes = ['.', '/', '@wallpaperdb/'];
const externalPackages: Plugin = {
  name: 'external-packages',
  setup(builder) {
    builder.onResolve({ filter: /.*/ }, (args) => {
      if (
        args.kind === 'entry-point' ||
        bundledPathPrefixes.some((prefix) => args.path.startsWith(prefix))
      )
        return undefined;
      return { path: args.path, external: true };
    });
  },
};
await build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  outfile: 'dist/main.js',
  sourcemap: true,
  plugins: [externalPackages],
});
