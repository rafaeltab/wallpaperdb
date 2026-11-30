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

RUN turbo prune @wallpaperdb/color-extractor --docker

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
RUN adduser --system --uid 1001 colorextr

WORKDIR /app/apps/color-extractor

# Copy built application and dependencies from builder
# Preserve pnpm workspace structure for proper module resolution
COPY --from=builder --chown=colorextr:nodejs /app/apps/color-extractor/dist/*.mjs /app/apps/color-extractor/dist/*.mjs.map ./dist/
COPY --from=builder --chown=colorextr:nodejs /app/apps/color-extractor/node_modules ./node_modules
COPY --from=builder --chown=colorextr:nodejs /app/node_modules /app/node_modules

USER colorextr

EXPOSE 3007

CMD ["node", "dist/index.mjs"]
