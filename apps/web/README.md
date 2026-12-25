# Web

The browser application lets people discover wallpapers, upload their own, and manage contributor Profiles.

## Core capabilities

- Browse an infinite-scroll masonry gallery, filter by contributor, format, and aspect ratio, and rank results by color preference.
- View wallpapers with contributor attribution and metadata, compare available renditions, download a selected size, and share links.
- Upload multiple files with per-file progress and results, retry failures, and pause or resume the queue when an upload quota applies.
- Visit public contributor Profiles and browse their wallpapers through current Handles and active aliases.
- Edit Display names, Handles, and Markdown Biographies; manage pictures and previous Handles; preview saved Profiles and preserve drafts when edits conflict.
- Choose light, dark, or system appearance and retain the preference between visits.

## Technology choices

React and TanStack Router provide the application and its navigation. TanStack Query manages service data and refreshes after accepted changes. The workspace's [React Muuri wrapper](../../packages/react-muuri/README.md) provides the masonry gallery layout.

Profile edits go to the owning User service; public pages read Gateway's projection, which can take a moment to catch up.

Local static Profile picture sources follow [Ingestor's dimension admission limits](../ingestor/src/capabilities/ingestion/implementation.ts) to bound decoding before canonical reduction. The [browser source inspector](src/features/picture-editor/adapters/source.ts) checks headers before starting either decoder. Asset's picture policy sets the limits of the processed upload.

The picture editor [recognizes HDR](src/features/picture-editor/adapters/recognition/index.ts) from container metadata before any browser decoder runs, because a decoder would silently turn HDR into SDR. [ADR 0009](../../docs/adr/0009-process-temporary-hdr-profile-picture-sources-in-media.md) assigns HDR processing to Asset, whose inspection stays authoritative. The [confirmed source policy](https://github.com/rafaeltab/wallpaperdb/issues/270#issuecomment-5902621514) requires classification before SDR normalization.

## Development access

Uploads support non-secure development HTTP origins, including remote Tailscale hostnames. The [browser UUID helper](src/lib/browser-uuid.ts) retains cryptographic UUID v4 identifiers when native `crypto.randomUUID()` is unavailable. The [browser journey guidance](../web-e2e/README.md) describes automatic localhost and non-secure HTTP regression coverage through real services.

## Frontend feature decisions

Feature policies use plain TypeScript, while React and browser adapters handle rendering and effects. See the [coding guidelines index](../../CODING_STANDARDS.md) for frontend guidance and the [architecture test](test/features/feature-architecture.test.ts) for enforced feature boundaries.

Picture processing contracts use real Chromium because GIF composition, Canvas encoding, workers, and cancellation require browser APIs. Install Chromium before the first local test run with `make run PACKAGE=web SCRIPT=test:browser:install`; the [workspace install script](package.json) supplies the browser and its system dependencies, while [CI setup](../../.github/workflows/ci.yml) installs only the headless browser binaries required by uncached coverage tasks on `ubuntu-24.04`. The [browser configuration](vitest.browser.config.ts) runs real-Chromium tests separately from the Node and jsdom [configuration](vitest.config.ts). The [package scripts](package.json) run both configurations and select tests by their [glossary tags](test/helpers/tags.ts), so failure and timing cases do not expand the service journey matrix. Test files ending in `.dom.test.ts(x)` run with jsdom and [DOM setup](test/setup.ts); other Node tests run without browser globals.
