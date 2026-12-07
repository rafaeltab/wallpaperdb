// Mirrors @wallpaperdb/vitest-config's defineNativeConfig: native Node loading of compiled output.
export const tags = [{ name: 'scope/capability' }];
export function config(test) {
  return {
    test: {
      include: ['dist/compiled/test/**/*.test.js'],
      tags,
      tagsFilter: ['scope/capability'],
      experimental: { viteModuleRunner: false, nodeLoader: false },
      ...test,
    },
  };
}
