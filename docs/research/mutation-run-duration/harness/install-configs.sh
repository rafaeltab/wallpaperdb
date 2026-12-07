#!/usr/bin/env bash
# Copy the measurement Vitest configs into each service (untracked files).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
apps=$(cd "$here/../../../../apps" && pwd)
for svc in asset color-extractor factory tags user variant-generator; do
  cp "$here/vitest.measure.config.ts" "$apps/$svc/"
done
for svc in gateway ingestor; do
  sed 's/vitest.mutation.config.ts/vitest.mutation.unit.config.ts/' \
    "$here/vitest.measure.config.ts" > "$apps/$svc/vitest.measure.config.ts"
done
cp "$here/vitest.measure.wallpaper.config.ts" "$apps/wallpaper/vitest.measure.config.ts"
# Factory's HTTP asset test needs the built frontend in dist/ (adapter code, not
# capability code), which the sandbox does not copy.
sed -i "s|^export default config;|config.test.exclude = [...(config.test.exclude ?? []), 'test/assets.unit.test.ts'];\nexport default config;|" \
  "$apps/factory/vitest.measure.config.ts"
