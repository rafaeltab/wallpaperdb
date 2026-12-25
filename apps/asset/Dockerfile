# syntax=docker/dockerfile:1.20

# hdr-toolchain:begin (identical in Dockerfile and Dockerfile.dev)
# Pinned native HDR tools, statically linked so the same bytes run in the service image and in
# native adapter tests on the host. Changing a source, flag or patch needs a new revision.
FROM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS hdr_toolchain_build
RUN apk add --no-cache autoconf automake binutils build-base cmake libtool linux-headers meson \
    nasm perl pkgconf samurai xz
ADD --checksum=sha256:bb329a0a2cd0274d05519d61c667c062e06990d72e125ee2dfa8de64f0119d16 \
    https://github.com/madler/zlib/releases/download/v1.3.2/zlib-1.3.2.tar.gz /src/zlib.tar.gz
ADD --checksum=sha256:2540302a1844ad2b2b501977abecfa850f265f97b78f065a712ab4074a89f5b5 \
    https://codeload.github.com/pnggroup/libpng/tar.gz/refs/tags/v1.6.59 /src/libpng.tar.gz
ADD --checksum=sha256:6d47c2b56790451c118a7a5d6a905c7a0f0ca51ba7adeaf5321f576d95ed385a \
    https://github.com/libjpeg-turbo/libjpeg-turbo/releases/download/3.2.2/libjpeg-turbo-3.2.2.tar.gz /src/libjpeg-turbo.tar.gz
ADD --checksum=sha256:44bf90dbd23e734d50e70a8c41c285193922938bd0d3bc2ee56764d181d55ef5 \
    https://storage.googleapis.com/aom-releases/libaom-3.14.1.tar.gz /src/aom.tar.gz
ADD --checksum=sha256:732010aa5ef461fa93355ed2c6c5fedb48ddc4b74e697eaabe8907eaeb943011 \
    https://downloads.videolan.org/pub/videolan/dav1d/1.5.3/dav1d-1.5.3.tar.xz /src/dav1d.tar.xz
ADD --checksum=sha256:be89390f13a5c9b2388ce0f44a5e89364a20c1c57ce46d382b1fcc3967057577 \
    https://codeload.github.com/sekrit-twc/zimg/tar.gz/refs/tags/release-3.0.6 /src/zimg.tar.gz
ADD --checksum=sha256:d4aea31a4becb3273ba7968221be2e48148ba05eb8a68d14e671963e17785648 \
    https://codeload.github.com/AOMediaCodec/libavif/tar.gz/refs/tags/v1.4.1 /src/libavif.tar.gz
ADD --checksum=sha256:7727b0498851e5b6a6fcd734eb667a8a231897e2c86a357aec51cc0664813060 \
    https://codeload.github.com/kmurray/libargparse/tar.gz/ee74d1b53bd680748af14e737378de57e2a0a954 /src/argparse.tar.gz
ADD --checksum=sha256:464beb5e7bf0c311e68b45ae2f04e9cc2af88851abb4082231742a74d97b524c \
    https://ffmpeg.org/releases/ffmpeg-8.1.2.tar.xz /src/ffmpeg.tar.xz
COPY apps/asset/hdr-toolchain/ /src/
RUN sh /src/build.sh

# Export target: `docker buildx build --target hdr_toolchain --output <directory>`.
FROM scratch AS hdr_toolchain
COPY --from=hdr_toolchain_build /bundle/ /
# hdr-toolchain:end

FROM node:22.22.3-alpine AS base

WORKDIR /app

FROM base AS build_base 

RUN apk update && apk add --no-cache libc6-compat

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"

COPY package.json ./
RUN corepack enable && corepack prepare "$(node -p 'require("./package.json").packageManager')" --activate

RUN pnpm install -g "turbo@$(node -p 'require("./package.json").devDependencies.turbo')"

FROM build_base AS pruner

COPY . .
 
RUN turbo prune @wallpaperdb/asset --docker
 
FROM build_base AS builder
 
# First install the dependencies (as they change less often)
COPY --from=pruner /app/out/json/ .
RUN pnpm install --frozen-lockfile
 
# Build the project
COPY --from=pruner /app/out/full/ .
RUN turbo run build

FROM base AS runner

RUN apk update && apk add --no-cache libc6-compat

# Don't run production as root
RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 asset

WORKDIR /app/apps/asset

# Copy built application and dependencies from builder
# Preserve pnpm workspace structure for proper module resolution
COPY --from=builder --chown=asset:nodejs /app/apps/asset/dist/*.mjs /app/apps/asset/dist/*.mjs.map ./dist/
COPY --from=builder --chown=asset:nodejs /app/apps/asset/node_modules ./node_modules
COPY --from=builder --chown=asset:nodejs /app/node_modules /app/node_modules
COPY --from=hdr_toolchain / /opt/wallpaperdb/hdr-toolchain/
ENV ASSET_HDR_TOOLCHAIN_DIR=/opt/wallpaperdb/hdr-toolchain

USER asset

EXPOSE 3000

CMD ["node", "dist/index.mjs"]
