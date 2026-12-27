# Wallpaper sourcing and ownership verification

Research completed 2026-12-25. This note covers legal constraints for seeding
a wallpaper catalog and practical ways to verify or handle ownership claims.
It summarizes public licenses, platform terms, and U.S. copyright statutes. It
is not legal advice; review launch terms with an IP attorney.

## Why scraping Wallhaven or stock sites does not work

### Scraping and letting owners claim later

You cannot scrape a user-uploaded site like [Wallhaven](https://wallhaven.cc/terms),
re-host its files, and rely on a "claim ownership" or takedown flow to stay
compliant.

- **No DMCA safe harbor for operator uploads.** Under [17 U.S.C. § 512(c)](https://www.law.cornell.edu/uscode/text/17/512),
  platform safe harbor covers material stored "at the direction of a user."
  Content fetched and published by the platform operator is direct copying and
  distribution, not user-directed storage.
- **No redistribution grant.** Wallhaven is a user-uploaded aggregator. It does
  not hold the underlying copyrights and cannot grant a redistribution license.

### Free stock photo platforms

Major free stock libraries prohibit compiling their catalogs into a competing
stock or wallpaper platform:

- **[Unsplash License](https://unsplash.com/license):** Excludes compiling
  images to replicate a similar or competing service.
- **[Pexels License](https://www.pexels.com/license/) and [API docs](https://www.pexels.com/api/documentation/):**
  Prohibit redistributing standalone photos on stock or wallpaper platforms and
  replicating core functionality.
- **[Pixabay Content License](https://pixabay.com/service/license-summary/):**
  Prohibits redistributing standalone files on other stock or wallpaper
  platforms.

## Legal sources for seeding a wallpaper catalog

Pre-populate the catalog only with works whose licenses explicitly permit
redistribution and re-hosting: **Public Domain / CC0** (no attribution
required) and **CC BY / CC BY-SA** (permitted with attribution and license
link).

Avoid **CC-NC** if the site may ever run ads or monetize. Avoid **CC-ND** if
the platform crops or modifies images.

### Technical renditions under CC 4.0

Under [Creative Commons 4.0, Section 2(a)(4)](https://creativecommons.org/licenses/by/4.0/legalcode.en),
technical modifications required to use a work across formats or media—such as
resizing, format conversion, or transcoding—never create an "adaptation."
Serving resized or transcoded renditions of CC BY or CC BY-SA wallpapers does
not trigger ShareAlike on the application.

Sharing those renditions still triggers [Section 3(a)(1)(B)](https://creativecommons.org/licenses/by/4.0/legalcode.en):
you must indicate that you modified the licensed material and retain any
indication of previous modifications, alongside attribution and the license
link.

### High-resolution bulk sources

| Source | License | Access and constraints |
| --- | --- | --- |
| [Openverse API](https://docs.openverse.org/) | Aggregates `cc0`, `pdm`, `by`, `by-sa`, and others | Public REST API (`api.openverse.org/v1/images/`). Filter to `cc0,pdm` or add `by,by-sa` when displaying attribution. Returns structured `creator`, `license`, and attribution fields. |
| [Wikimedia Commons](https://commons.wikimedia.org/wiki/Commons:Reusing_content_outside_Wikimedia) | Per-file (PD, CC0, CC BY, CC BY-SA) | Featured Pictures and Quality Images offer high-resolution photography and art. Machine-readable license and author metadata are available through Wikimedia APIs. |
| U.S. federal agencies ([NASA](https://www.nasa.gov/nasa-brand-center/images-and-media/), NPS, USGS, NOAA) | Public domain ([17 U.S.C. § 105](https://www.law.cornell.edu/uscode/text/17/105)) | Space, earth, and nature imagery. Exclude third-party copyrighted items hosted on agency sites, do not use agency logos or insignia, and do not imply endorsement. |
| [Smithsonian Open Access](https://www.si.edu/openaccess) | [CC0](https://creativecommons.org/publicdomain/zero/1.0/) | Millions of 2D/3D items via EDAN API or bulk sync from AWS Open Data (`s3://smithsonian-open-access` with `--no-sign-request`). |
| [The Met Collection](https://github.com/metmuseum/openaccess) and [Art Institute of Chicago](https://api.artic.edu/) | [CC0](https://creativecommons.org/publicdomain/zero/1.0/) (public domain subset) | No API key required. High-resolution JPEGs (and IIIF for AIC) suited to fine-art wallpapers. |
| [Flickr API](https://www.flickr.com/services/api/tos/) | Per-photo (filterable by CC0/PD/CC BY) | Requires a Commercial API Key if the platform is commercial. Respect each photo's individual license. |
| Direct creator seeding | Platform Terms of Service | Invite or commission artists and photographers to upload directly as users under the platform's Terms of Service. |

## Establishing and verifying ownership

Under [17 U.S.C. § 102](https://www.law.cornell.edu/uscode/text/17/102) and the
Berne Convention, copyright arises automatically when a work is created.
Registration and watermarks are not required to own a wallpaper. Platforms are
not expected to adjudicate copyright at upload time; instead, ownership is
handled in three layers.

### 1. Standard user uploads (UGC safe harbor)

1. Require uploaders to accept Terms of Service warranting they hold the
   necessary rights and granting the platform a non-exclusive license to host,
   transcode, and distribute the file.
2. Register a DMCA Designated Agent with the U.S. Copyright Office and publish
   a takedown contact.
3. Act expeditiously on valid takedown notices and enforce a repeat-infringer
   policy under [17 U.S.C. § 512(c)](https://www.law.cornell.edu/uscode/text/17/512).
4. Provide an equivalent notice-and-action reporting path for EU users under
   Article 16 of the [EU Digital Services Act](https://eur-lex.europa.eu/eli/reg/2022/2065/oj).

### 2. Verifying a creator or ownership claim

Ordered from strongest to weakest practical signal:

1. **Original non-public source files:** Uncropped camera RAW files (`.CR2`,
   `.NEF`, `.ARW`, `.DNG`), higher-resolution masters, or layered project files
   (`.PSD`, `.BLEND`, `.AI`) not published elsewhere.
2. **External portfolio verification:** Proof of control over an established
   account where the work appeared earlier (ArtStation, DeviantArt, Flickr,
   Instagram, Pixiv, or a personal domain) via OAuth, a temporary bio token,
   `rel="me"`, or a DNS TXT record.
3. **Cryptographic provenance ([C2PA](https://spec.c2pa.org/specifications/specifications/2.5/specs/C2PA_Specification)
   Content Credentials):** A valid signature protects the assertions present in
   the manifest and identifies the *signer* (typically a camera, editing tool,
   or service), not the human creator or copyright owner. Treat a signed
   manifest as supporting provenance only; verifying a human creator requires a
   separate verified identity assertion (such as a [C2PA/CAWG identity assertion](https://spec.c2pa.org/specifications/specifications/2.4/identity/identity.html))
   or external proof.
4. **Weak corroboration only:** EXIF/IPTC metadata and watermarks are trivial
   to spoof or strip and should not be used alone.

### 3. Disputed ownership

Do not adjudicate competing ownership claims directly. Follow the statutory
notice-and-counter-notice process under [17 U.S.C. § 512](https://www.law.cornell.edu/uscode/text/17/512):

1. On a valid **§ 512(c)(3)** takedown notice, disable access and notify the
   uploader.
2. If the uploader submits a valid **§ 512(g)** counter-notification (signed
   under penalty of perjury, consenting to federal court jurisdiction), forward
   it to the claimant.
3. Restore the wallpaper in 10–14 business days unless the claimant provides
   notice of a filed lawsuit.

## Implementation implications

- Separate operator-seeded open-license wallpapers from user-uploaded
  wallpapers in the data model.
- Store `license`, `attribution`, `sourceUrl`, and prior modification notices
  as first-class fields so required CC attribution and rendition-modification
  notices render automatically.
- Preserve C2PA manifests when present, or inspect them during ingest before
  generating renditions.
